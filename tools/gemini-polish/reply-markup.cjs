const { setTimeout: delay } = require('node:timers/promises');
const { formatReplyForDisplay } = require('./reply-display-format.cjs');

const linkLineNumber = /\((?:line[ \t]+\d+|第[ \t]*\d+[ \t]*行)\)(?=[ \t]*$)/i;
const horizontalWhitespace = /^[ \t]*$/;
const leadingWhitespace = /^[ \t]+/;
const trailingWhitespace = /[ \t]+$/;
const textContainers = new Set([
    'paragraph', 'atxHeadingText', 'setextHeadingText', 'tableContent',
    'labelText', 'strongText', 'emphasisText', 'strikethroughText'
]);
const inlineProtection = new Map([
    ['codeText', { syntax: 'CODE' }],
    ['link', { syntax: 'LINK' }],
    ['image', { syntax: 'IMAGE' }]
]);
const emphasisSyntaxByTokenType = new Map([
    ['strongSequence', 'BOLD'],
    ['emphasisSequence', 'ITALIC'],
    ['strikethroughSequence', 'STRIKETHROUGH']
]);
const paragraphContainers = new Set(['blockQuote', 'listOrdered', 'listUnordered']);
const paragraphLayoutTokens = new Set([
    'content', 'paragraph', 'lineEnding', 'lineEndingBlank',
    'linePrefix', 'lineSuffix', 'hardBreakEscape', 'hardBreakTrailing'
]);
const paragraphLineBreak = /^[ \t]*\\?(?:\r\n|[\r\n])[ \t]*$/;
const literalTextToken = /^(?:data$|escapeMarker$|character(?:Escape|Reference))/;
const inlineCodeMarker = '⟦CODE⟧';
const emphasisMarkers = new Map([['⟦BOLD⟧', '**'], ['⟦ITALIC⟧', '*'], ['⟦STRIKETHROUGH⟧', '~~']]);
// A pair is one piece. A lone CODE marker stays in the text so it can be reported.
const placeholderSeparator = /(⟦CODE⟧[\s\S]*?⟦CODE⟧|⟦(?!CODE⟧)[^⟦⟧]*⟧)/u;
const placeholderBracket = /[⟦⟧]/u;
const numberedPlaceholder = /_\d+⟧$/u;
const graphemes = new Intl.Segmenter();

const byStart = (first, second) => first.start - second.start;
const isImage = (token) => token.type === 'image';

const escapeMarkdownText = (text) => text.replace(/[!-/:-@[-`{-~]/g, '\\$&');

async function parseMarkup(text) {
    const { parse, postprocess, preprocess } = await import('micromark');
    const { gfm } = await import('micromark-extension-gfm');
    const parser = parse({ extensions: [gfm(), codexAnnotations(text)] });
    return postprocess(parser.document().write(preprocess()(text, undefined, true)));
}

function codexAnnotations(source) {
    const marker = /:codex-annotation\{index="\d+"(?:[ \t]+id="[^"\r\n]+")?\}/y;
    const bomLength = Number(source.startsWith('\uFEFF'));
    const colon = ':'.charCodeAt(0);
    return { text: { [colon]: { name: 'codexAnnotation', tokenize } } };

    function tokenize(effects, ok, nok) {
        const context = this;
        const start = context.now().offset + bomLength;
        marker.lastIndex = start;
        if (!marker.test(source)) {
            return nok;
        }
        const end = marker.lastIndex;
        const lineStart = Math.max(source.lastIndexOf('\n', start - 1), source.lastIndexOf('\r', start - 1)) + 1;
        const onlyAnnotationOnLine = horizontalWhitespace.test(source.slice(Math.max(lineStart, bomLength), start)) &&
            /^[ \t]*(?=[\r\n]|$)/.test(source.slice(end));
        effects.enter('codexAnnotation', {
            polishProtection: { syntax: 'ANNOTATION', onlyAnnotationOnLine }
        });
        return consumeMarker;

        function consumeMarker(code) {
            if (context.now().offset + bomLength === end) {
                effects.exit('codexAnnotation');
                return ok(code);
            }
            // A Markdown container such as a table cell can end inside the raw match.
            if (code === null) {
                return nok(code);
            }
            effects.consume(code);
            return consumeMarker;
        }
    }
}

function markupStructure(events) {
    const structure = [];
    let containerDepth = 0;
    for (const [direction, { type }] of events) {
        if (paragraphContainers.has(type)) {
            containerDepth += direction === 'enter' ? 1 : -1;
        }
        // Line breaks and paragraph boundaries can change in ordinary prose.
        if (literalTextToken.test(type) || (containerDepth === 0 && paragraphLayoutTokens.has(type))) {
            continue;
        }
        structure.push(direction + ':' + type);
    }
    return structure.join(' ');
}

async function prepareReply(original) {
    const events = await parseMarkup(original);
    const { spans, blockEnds } = collectSpans(original, events);
    const parts = spans.sort(byStart).map((span) => {
        if (span.kind === 'text') {
            const raw = original.slice(span.start, span.end);
            return { ...span, kind: 'fragment', template: [{ raw }], draftText: raw };
        }
        return span;
    });
    const draft = [];
    const hasEditableText = parts.some((part) => part.kind === 'fragment' && part.draftText !== undefined);
    for (const part of parts) {
        if (hasEditableText && part.draftText !== undefined) {
            part.id = draft.length + 1;
            draft.push({ id: part.id, text: part.draftText });
        }
    }
    const blockRanges = [];
    let partEnd = 0;
    let lastId;
    for (const end of blockEnds) {
        while (parts[partEnd]?.end <= end) {
            lastId = parts[partEnd++].id ?? lastId;
        }
        // A fragment can span a paragraph and the code block that follows it.
        if (lastId !== undefined && !(parts[partEnd]?.start < end)) {
            blockRanges.push({ end, partEnd });
            lastId = undefined;
        }
    }
    if (lastId !== undefined || parts.slice(partEnd).some(({ id }) => id !== undefined)) {
        blockRanges.push({ end: original.length, partEnd: parts.length });
    }
    return { draft, parts, blockRanges };
}

function collectSpans(original, events) {
    const bomLength = Number(original.startsWith('\uFEFF'));
    const offsetOf = ({ offset }) => offset + bomLength;
    const spans = [];
    const blockEnds = [];
    const parents = [];
    const editableLinkEnds = new WeakMap();
    let inlineSpans;
    let inlineCodeText = '';
    for (const [direction, token, context] of events) {
        const { type } = token;
        const isTableCell = type === 'tableContent';
        const start = offsetOf(token.start);
        const end = offsetOf(token.end);
        if (direction === 'enter') {
            if (type === 'paragraph' || isTableCell) {
                inlineSpans = [];
            }
            else if (type === 'codeText') {
                inlineCodeText = '';
            }
            else if (type === 'labelText' && !inlineSpans && !parents.some(isImage)) {
                // Micromark wraps labelText in a label inside the link.
                const link = parents.at(-2);
                if (original[offsetOf(link.end) - 1] === ')') {
                    const suffix = original.slice(start, end).search(linkLineNumber);
                    editableLinkEnds.set(link, suffix < 0 ? end : start + suffix);
                }
            }
            parents.push(token);
            continue;
        }

        parents.pop();
        if (parents.length === 0) {
            // Top-level blocks keep all cells of a table and items of a list together.
            blockEnds.push(end);
        }
        if (parents.at(-1)?.type === 'codeText') {
            if (type === 'codeTextData') {
                inlineCodeText += context.sliceSerialize(token);
            }
            else if (type === 'lineEnding') {
                inlineCodeText += ' ';
            }
            continue;
        }
        if (type === 'codeFenced' || type === 'codeIndented') {
            const previous = spans.at(-1);
            if (previous?.canReflow && previous.draftText !== undefined &&
                /^[ \t\r\n]*$/.test(original.slice(previous.end, start))) {
                previous.codeCount += 1;
                const placeholder = '⟦CODE_' + previous.codeCount + '⟧';
                // Keep the original gap and code together, even if the model moves the line break.
                previous.template.push({
                    syntax: 'CODE', codeBlock: true, placeholder,
                    raw: original.slice(previous.end, end)
                }, { raw: '' });
                previous.draftText += '\n' + placeholder;
                previous.end = end;
            }
            else {
                // A block outside an editable paragraph has its own fragment ID.
                const placeholder = '⟦CODE_1⟧';
                const codeBlock = { placeholder, syntax: 'CODE', codeBlock: true, raw: original.slice(start, end) };
                spans.push({ kind: 'literal', start, end, draftText: placeholder, template: [{ raw: '' }, codeBlock, { raw: '' }] });
            }
            continue;
        }
        if (type === 'paragraph' || isTableCell) {
            const canReflow = !isTableCell && !parents.some((parent) => paragraphContainers.has(parent.type));
            if (inlineSpans.length) {
                for (const part of collectInlineFragments(original, { start, end, spans: inlineSpans, canReflow, isTableCell })) {
                    spans.push(part);
                }
            }
            inlineSpans = undefined;
            continue;
        }
        const emphasisSyntax = emphasisSyntaxByTokenType.get(type);
        const protection = inlineSpans && (token.polishProtection ?? inlineProtection.get(type));
        const prose = type === 'data' && textContainers.has(parents.at(-1)?.type);
        if (!(emphasisSyntax || protection || prose) || parents.some(isImage)) {
            continue;
        }
        const link = parents.findLast((parent) => parent.type === 'link');
        const editableEnd = link ? editableLinkEnds.get(link) : end;
        if (editableEnd === undefined) {
            continue;
        }
        const target = inlineSpans ?? spans;
        if (emphasisSyntax) {
            const emphasisBoundary = start === offsetOf(parents.at(-1).start) ? 'opening' : 'closing';
            target.push({ kind: 'literal', start, end, syntax: emphasisSyntax, emphasisBoundary });
        }
        else if (protection) {
            const piece = { kind: 'literal', start, end, ...protection };
            if (type === 'codeText') {
                piece.codeText = inlineCodeText;
            }
            target.push(piece);
        }
        else {
            const source = original.slice(start, Math.min(end, editableEnd));
            const text = source.trim();
            if (text && (inlineSpans || /\p{L}/u.test(text))) {
                const textStart = start + source.indexOf(text);
                target.push({ kind: 'text', start: textStart, end: textStart + text.length });
            }
        }
    }
    return { spans, blockEnds };
}

function* sourcePieces(original, spans, cursor = 0, end = original.length) {
    for (const { start, end: spanEnd, ...piece } of spans) {
        yield { kind: 'literal', start: cursor, end: start, raw: original.slice(cursor, start) };
        yield { ...piece, start, end: spanEnd, raw: original.slice(start, spanEnd) };
        cursor = spanEnd;
    }
    yield { kind: 'literal', start: cursor, end, raw: original.slice(cursor, end) };
}

function* collectInlineFragments(original, { spans, start, end, canReflow, isTableCell }) {
    let fragmentPieces = [];
    for (const piece of sourcePieces(original, spans.sort(byStart), start, end)) {
        if (piece.kind === 'text' || piece.syntax) {
            fragmentPieces.push(piece);
            continue;
        }
        const foldsToSpace = canReflow && paragraphLineBreak.test(piece.raw);
        if (horizontalWhitespace.test(piece.raw) || foldsToSpace) {
            if (fragmentPieces.length && piece.raw) {
                fragmentPieces.push({ ...piece, foldsToSpace });
            }
            continue;
        }

        if (isTableCell) {
            // Preserve other inline syntax without splitting the cell into several draft items.
            fragmentPieces.push({ ...piece, syntax: 'MARKUP' });
            continue;
        }
        // Unrecognized Markdown stays in the original between editable fragments.
        if (fragmentPieces.length) {
            yield prepareParagraph(fragmentPieces, canReflow, isTableCell);
            fragmentPieces = [];
        }
    }
    if (fragmentPieces.length) {
        yield prepareParagraph(fragmentPieces, canReflow, isTableCell);
    }
}

function prepareParagraph(pieces, canReflow, isTableCell) {
    // Whitespace at a fragment boundary stays with the surrounding original.
    while (pieces.at(-1).kind === 'literal' && !pieces.at(-1).syntax) {
        pieces.pop();
    }
    const template = [{ raw: '' }];
    const placeholderCounts = new Map();
    for (const { raw, kind, syntax, codeText, emphasisBoundary, foldsToSpace } of pieces) {
        const slot = template.at(-1);
        if (kind === 'text' || horizontalWhitespace.test(raw)) {
            slot.raw += raw;
            if (slot.draftRaw !== undefined) {
                slot.draftRaw += raw;
            }
        }
        else if (foldsToSpace) {
            slot.draftRaw = (slot.draftRaw ?? slot.raw) + ' ';
            slot.raw += raw;
        }
        else {
            if (emphasisBoundary === 'opening') {
                slot.preserveTrailingSpace = true;
            }
            const draftSlotText = slot.draftRaw ?? slot.raw;
            if (syntax === 'CODE' && template.at(-2)?.syntax === 'CODE' && horizontalWhitespace.test(draftSlotText)) {
                slot.codeSeparator = draftSlotText;
            }
            let placeholder;
            if (emphasisBoundary) {
                placeholder = '⟦' + syntax + '⟧';
            }
            else {
                const number = (placeholderCounts.get(syntax) ?? 0) + 1;
                placeholderCounts.set(syntax, number);
                placeholder = codeText === undefined
                    ? '⟦' + syntax + '_' + number + '⟧'
                    : inlineCodeMarker + codeText + inlineCodeMarker;
            }
            template.push({ raw, placeholder, syntax }, {
                raw: '',
                preserveLeadingSpace: emphasisBoundary === 'closing'
            });
        }
    }
    const prose = pieces.filter((piece) => piece.kind === 'text');
    const hasPolishableText = prose.some(({ raw }) => /[\p{L}。]/u.test(raw));
    const eligible = (hasPolishableText || pieces.some((piece) => piece.onlyAnnotationOnLine)) &&
        !prose.some(({ raw }) => placeholderBracket.test(raw)) &&
        !pieces.some(({ codeText }) => codeText?.includes(inlineCodeMarker));
    const draftText = eligible
        ? template.map((piece) => piece.placeholder ?? piece.draftRaw ?? piece.raw).join('')
        : undefined;
    return {
        kind: 'fragment', start: pieces[0].start, end: pieces.at(-1).end, template, draftText,
        canReflow, isTableCell, codeCount: placeholderCounts.get('CODE') ?? 0
    };
}

function* characterSteps(oldChars, newChars) {
    const sharedLength = Math.min(oldChars.length, newChars.length);
    let start = 0;
    let suffixLength = 0;
    while (start < sharedLength && oldChars[start] === newChars[start]) {
        start++;
    }
    while (start + suffixLength < sharedLength && oldChars.at(-1 - suffixLength) === newChars.at(-1 - suffixLength)) {
        suffixLength++;
    }

    const oldLength = oldChars.length - start - suffixLength;
    const newLength = newChars.length - start - suffixLength;
    for (let step = 0; step < Math.max(oldLength, newLength); step++) {
        const oldEnd = start + Math.min(step, oldLength);
        const newEnd = start + Math.min(step, newLength);
        yield newChars.slice(0, newEnd).concat(oldChars.slice(oldEnd));
    }
}

async function displaySections(markdown) {
    const { spans } = collectSpans(markdown, await parseMarkup(markdown));
    const sections = [[]];
    for (const part of sourcePieces(markdown, spans.sort(byStart))) {
        const editable = part.canReflow || part.isTableCell;
        const pieces = editable ? part.template : [part];
        const displayPieces = pieces.map((piece) => ({
            raw: piece.raw,
            chars: editable && !piece.placeholder
                ? Array.from(graphemes.segment(piece.raw.replace(/\\([\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e])/g, '$1')),
                    ({ segment }) => segment) : []
        }));
        if (part.isTableCell) {
            sections.push([]);
        }
        sections.at(-1).push(...displayPieces);
    }
    return sections;
}

async function* displayFrames(original, final, shouldStop) {
    if (original === final) {
        return;
    }
    const [before, after] = await Promise.all([displaySections(original), displaySections(final)]);
    if (before.length !== after.length) {
        return;
    }
    const sections = before.map((pieces) => pieces.map(({ raw }) => raw).join(''));
    for (const [index, section] of after.entries()) {
        const finalText = section.map(({ raw }) => raw).join('');
        if (sections[index] === finalText) {
            continue;
        }
        sections[index] = finalText;
        const settled = sections.join('');
        let structure;
        const lastTextPiece = section.findLast(({ chars }) => chars.length);
        if (lastTextPiece) {
            const oldChars = before[index].flatMap(({ chars }) => chars);
            const newChars = section.flatMap(({ chars }) => chars);
            for (const chars of characterSteps(oldChars, newChars)) {
                if (shouldStop()) {
                    return;
                }
                let offset = 0;
                sections[index] = section.map((piece) => {
                    if (!piece.chars.length) {
                        return piece.raw;
                    }
                    const end = piece === lastTextPiece ? chars.length : offset + piece.chars.length;
                    const text = escapeMarkdownText(chars.slice(offset, end).join(''));
                    offset = end;
                    return text;
                }).join('');
                const frame = sections.join('');
                structure ??= markupStructure(await parseMarkup(settled));
                if (markupStructure(await parseMarkup(frame)) === structure) {
                    yield frame;
                }
            }
        }
        sections[index] = finalText;
        yield settled;
    }
}

function restoreInlineCode(marker, isTableCell) {
    let code = marker.slice(inlineCodeMarker.length, -inlineCodeMarker.length);
    if (isTableCell) {
        code = code.replace(/(\\*)\|/g, (pipe, backslashes) => backslashes.length % 2 ? pipe : backslashes + '\\|');
    }
    const longestRun = (code.match(/`+/g) ?? []).reduce((length, run) => Math.max(length, run.length), 0);
    const delimiter = '`'.repeat(longestRun + 1);
    const needsPadding = code.startsWith('`') || code.endsWith('`') ||
        (code.startsWith(' ') && code.endsWith(' ') && /[^ ]/.test(code));
    const padding = needsPadding ? ' ' : '';
    return delimiter + padding + code + padding + delimiter;
}

function fillPiece(part, textById) {
    const { id, template, draftText } = part;
    const text = textById.get(id);
    if (text === undefined) {
        return [part];
    }
    if (text === draftText) {
        return template.map((piece) => piece.draftRaw === undefined ? piece : { ...piece, raw: piece.draftRaw });
    }
    const chunks = text.split(placeholderSeparator);
    const numberedMarkers = new Map(template.filter(({ placeholder }) =>
        placeholder && numberedPlaceholder.test(placeholder)).map((piece) => [piece.placeholder, piece]));
    const missingLinks = new Set(template.filter(({ syntax }) => syntax === 'LINK').map(({ placeholder }) => placeholder));
    const filled = [];
    for (const [index, chunk] of chunks.entries()) {
        if (index % 2) {
            const saved = numberedMarkers.get(chunk);
            let raw = saved?.raw ?? emphasisMarkers.get(chunk);
            if (chunk.startsWith(inlineCodeMarker)) {
                raw = restoreInlineCode(chunk, part.isTableCell);
            }
            if (raw === undefined) {
                return '无法回填占位符 ' + chunk;
            }
            if (saved?.codeBlock && !/^[ \t]*[\r\n]/.test(raw) && filled.some((piece) => piece.raw)) {
                raw = '\n\n' + raw;
            }
            missingLinks.delete(chunk);
            filled.push({ raw });
            continue;
        }

        if (chunk.includes(inlineCodeMarker)) {
            return '行内代码占位符 ⟦CODE⟧ 未配对';
        }
        const previous = chunks[index - 1];
        const next = chunks[index + 1];
        const slot = template[index];
        let restoredChunk = chunk;
        if (numberedMarkers.get(next)?.codeBlock) {
            restoredChunk = chunk.trimEnd();
        }
        else if (numberedMarkers.get(previous)?.codeBlock && (chunk.trim() || next)) {
            // Keep following prose off the code block's closing line.
            restoredChunk = '\n\n' + chunk.trimStart();
        }
        else if (!chunk && previous?.startsWith(inlineCodeMarker) && next?.startsWith(inlineCodeMarker)) {
            restoredChunk = slot?.codeSeparator || ' ';
        }
        if (slot?.preserveLeadingSpace && previous === template[index - 1]?.placeholder &&
            !leadingWhitespace.test(restoredChunk)) {
            restoredChunk = (slot.raw.match(leadingWhitespace)?.[0] ?? '') + restoredChunk;
        }
        if (slot?.preserveTrailingSpace && next === template[index + 1]?.placeholder &&
            !trailingWhitespace.test(restoredChunk)) {
            restoredChunk += slot.raw.match(trailingWhitespace)?.[0] ?? '';
        }
        filled.push({ raw: escapeMarkdownText(restoredChunk) });
    }
    if (missingLinks.size) {
        return '缺少链接占位符 ' + [...missingLinks].join('、');
    }
    return text ? filled : [part];
}

function createReplyRestorer(original, { parts, blockRanges }, updateReply, shutdownSignal, characterDelayMs) {
    const fragments = new Map();
    const textById = new Map();
    const blocks = blockRanges.map(({ end, partEnd }, index) => {
        const start = blockRanges[index - 1]?.end ?? 0;
        const blockParts = parts.slice(blockRanges[index - 1]?.partEnd ?? 0, partEnd);
        const block = { number: index + 1, start, end, parts: blockParts, original: original.slice(start, end), pending: 0 };
        for (const { id, canReflow } of blockParts) {
            if (id !== undefined) {
                fragments.set(id, { block, canReflow });
                block.pending++;
            }
        }
        return block;
    });
    const tail = original.slice(blocks.at(-1)?.end ?? 0);
    let nextBlock = 0;
    let displayQueue = Promise.resolve();
    let stopped = false;
    return { addFragment, finish, stop };

    function addFragment(fragment) {
        const entry = fragments.get(fragment?.id);
        if (!entry) {
            return '片段编号无效';
        }
        const { id, text } = fragment;
        const { block, canReflow } = entry;
        if (textById.has(id)) {
            block.failureReason ??= '润色片段编号重复';
        }
        else {
            let normalizedText;
            block.pending--;
            if (typeof text !== 'string') {
                block.failureReason ??= '润色片段正文必须是字符串';
            }
            else {
                const trimmed = text.replace(/\r\n?|[\u2028\u2029]/g, '\n').trim();
                normalizedText = canReflow ? trimmed : trimmed.replace(/[ \t]*\n[ \t\n]*/g, ' ');
            }
            textById.set(id, normalizedText);
        }
        enqueueReadyBlocks();
    }

    function enqueueReadyBlocks() {
        while (blocks[nextBlock] && (!blocks[nextBlock].pending || blocks[nextBlock].failureReason)) {
            const block = blocks[nextBlock++];
            displayQueue = displayQueue.then(() => displayBlock(block)).catch(() => {
                block.failureReason ??= '生成逐字显示内容时发生错误';
            });
        }
    }

    async function displayBlock(block) {
        const shouldStop = () => stopped || shutdownSignal.aborted || block.failureReason;
        if (shouldStop()) {
            return;
        }
        const pieces = [];
        for (const part of sourcePieces(original, block.parts, block.start, block.end)) {
            const filled = fillPiece(part, textById);
            if (typeof filled === 'string') {
                block.failureReason = filled;
                return;
            }
            pieces.push(...filled);
        }
        const restored = pieces.map(({ raw }) => raw).join('');
        const text = await formatReplyForDisplay(restored, parseMarkup);
        let displayed = block.original;
        for await (const frame of displayFrames(block.original, text, shouldStop)) {
            if (shouldStop()) {
                return;
            }
            if (frame !== displayed) {
                updateReply(assemble(block, frame));
                displayed = frame;
                await delay(characterDelayMs);
            }
        }
        if (!shouldStop()) {
            block.text = text;
            updateReply(assemble());
        }
    }

    function assemble(replacing, replacement) {
        return blocks.map((block) => {
            if (block === replacing) {
                return replacement;
            }
            return block.failureReason ? block.original : (block.text ?? block.original);
        }).join('') + tail;
    }

    function stop() {
        stopped = true;
    }

    async function finish() {
        for (const block of blocks) {
            if (block.pending) {
                block.failureReason ??= '缺少 ' + block.pending + ' 个润色片段';
            }
        }
        enqueueReadyBlocks();
        await displayQueue;

        const failures = blocks.filter((block) => block.failureReason)
            .map((block) => '第 ' + block.number + ' 段：' + block.failureReason);
        return { text: assemble(), failures };
    }
}

module.exports = { prepareReply, createReplyRestorer };
