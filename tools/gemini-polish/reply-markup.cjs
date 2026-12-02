const { setTimeout: delay } = require('node:timers/promises');
const { isDeepStrictEqual } = require('node:util');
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
// A pair is one protected piece. A lone CODE marker stays in the text and fails validation.
const placeholderSeparator = /(⟦CODE⟧[\s\S]*?⟦CODE⟧|⟦(?!CODE⟧)[^⟦⟧]*⟧)/u;
const placeholderBracket = /[⟦⟧]/u;
const numberPattern = /[+\-−]?\p{Nd}+(?:[.,，．]\p{Nd}+)*(?:[eE][+\-−]?\p{Nd}+)?[%％]?/gu;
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
            polishProtection: { syntax: 'ANNOTATION', preserveBlankSlots: true, onlyAnnotationOnLine }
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
            return { ...span, kind: 'fragment', template: [{ kind: 'text', raw }], draftText: raw, paragraph: false };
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
    return { draft, parts, blockRanges, structure: markupStructure(events) };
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
                    kind: 'protected', syntax: 'CODE', codeBlock: true, placeholder,
                    raw: original.slice(previous.end, end)
                }, { kind: 'fixedSpace', raw: '' });
                previous.draftText += '\n' + placeholder;
                previous.end = end;
            }
            else {
                // A block outside an editable paragraph has its own fragment ID.
                spans.push({ kind: 'literal', start, end, draftText: '⟦CODE_1⟧' });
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
            yield prepareParagraph(fragmentPieces, canReflow);
            fragmentPieces = [];
        }
    }
    if (fragmentPieces.length) {
        yield prepareParagraph(fragmentPieces, canReflow);
    }
}

function prepareParagraph(pieces, canReflow) {
    // Whitespace at a fragment boundary stays with the surrounding original.
    while (pieces.at(-1).kind === 'literal' && !pieces.at(-1).syntax) {
        pieces.pop();
    }
    const template = [{ kind: 'text', raw: '' }];
    const placeholderCounts = new Map();
    for (const { raw, kind, syntax, codeText, preserveBlankSlots, emphasisBoundary, foldsToSpace } of pieces) {
        const slot = template.at(-1);
        if (kind === 'text' || horizontalWhitespace.test(raw)) {
            if (kind === 'text') {
                slot.kind = 'text';
            }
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
            if (preserveBlankSlots && horizontalWhitespace.test(slot.raw)) {
                slot.kind = 'fixedSpace';
            }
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
            template.push({ kind: codeText === undefined ? 'protected' : 'inlineCode', raw, placeholder, syntax }, {
                kind: preserveBlankSlots ? 'fixedSpace' : 'text',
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
        paragraph: true, canReflow, codeCount: placeholderCounts.get('CODE') ?? 0
    };
}

function* characterSteps(before, after) {
    const oldChars = Array.from(graphemes.segment(before), ({ segment }) => segment);
    const newChars = Array.from(graphemes.segment(after), ({ segment }) => segment);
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
    for (let step = 1; step <= Math.max(oldLength, newLength); step++) {
        const oldEnd = start + Math.min(step, oldLength);
        const newEnd = start + Math.min(step, newLength);
        yield escapeMarkdownText(newChars.slice(0, newEnd).join('') + oldChars.slice(oldEnd).join(''));
    }
}

async function formatMatchingStructure(text, structure) {
    const events = await parseMarkup(text);
    if (markupStructure(events) === structure) {
        return formatReplyForDisplay(text, parseMarkup, events);
    }
}

function restoreInlineCode(marker) {
    const code = marker.slice(inlineCodeMarker.length, -inlineCodeMarker.length);
    const longestRun = (code.match(/`+/g) ?? []).reduce((length, run) => Math.max(length, run.length), 0);
    const delimiter = '`'.repeat(longestRun + 1);
    const needsPadding = code.startsWith('`') || code.endsWith('`') ||
        (code.startsWith(' ') && code.endsWith(' ') && /[^ ]/.test(code));
    const padding = needsPadding ? ' ' : '';
    return delimiter + padding + code + padding + delimiter;
}

function fillPiece(part, textById) {
    if (part.kind === 'literal') {
        return part.id === undefined || textById.get(part.id) === part.draftText
            ? [part] : '代码块占位符与原稿不一致';
    }
    const { id, template, draftText, paragraph } = part;
    const text = textById.get(id);
    if (text === undefined) {
        return template;
    }
    if (text === draftText) {
        return template.map((piece) => piece.draftRaw === undefined ? piece : { ...piece, raw: piece.draftRaw });
    }
    const chunks = paragraph ? text.split(placeholderSeparator) : [text];
    if (chunks.length !== template.length) {
        return '格式或代码占位符的数量与原稿不一致';
    }
    const originalMarkers = template.filter((piece) => piece.placeholder).map((piece) => piece.placeholder);
    const returnedMarkers = chunks.filter((_, index) => index % 2 === 1);
    const markersInOriginalOrder = isDeepStrictEqual(originalMarkers, returnedMarkers);
    if (!markersInOriginalOrder && !isDeepStrictEqual(originalMarkers.sort(), returnedMarkers.sort())) {
        return '润色稿更改了行内代码内容或格式标记';
    }
    const numberedMarkers = new Map(template.filter((piece) =>
        piece.kind === 'protected' && /_\d+⟧$/.test(piece.placeholder)).map((piece) => [piece.placeholder, piece]));
    const animate = part.canReflow && markersInOriginalOrder;
    const filled = [];
    for (const [index, piece] of template.entries()) {
        const chunk = numberedMarkers.get(chunks[index + 1])?.codeBlock ? chunks[index].trimEnd() : chunks[index];
        switch (piece.kind) {
            case 'inlineCode':
            case 'protected':
                filled.push(numberedMarkers.get(chunk) ?? {
                    kind: 'literal',
                    raw: emphasisMarkers.get(chunk) ?? restoreInlineCode(chunk)
                });
                break;
            case 'fixedSpace':
                if (!horizontalWhitespace.test(chunk)) {
                    return '原稿中固定留空的位置出现了文字';
                }
                filled.push(piece);
                break;
            case 'text': {
                if (paragraph && placeholderBracket.test(chunk)) {
                    return '正文中出现了无效的占位符';
                }
                if (paragraph && !isDeepStrictEqual(piece.raw.match(numberPattern), chunk.match(numberPattern))) {
                    return '正文中的数值与原稿不一致';
                }
                const previous = chunks[index - 1];
                const next = chunks[index + 1];
                let restoredChunk = chunk;
                if (!restoredChunk && previous?.startsWith(inlineCodeMarker) && next?.startsWith(inlineCodeMarker)) {
                    restoredChunk = piece.codeSeparator || ' ';
                }
                if (piece.preserveLeadingSpace && previous === template[index - 1]?.placeholder &&
                    !leadingWhitespace.test(restoredChunk)) {
                    const originalSpace = piece.raw.match(leadingWhitespace)?.[0] ?? '';
                    restoredChunk = originalSpace + restoredChunk;
                }
                if (piece.preserveTrailingSpace && next === template[index + 1]?.placeholder &&
                    !trailingWhitespace.test(restoredChunk)) {
                    restoredChunk += piece.raw.match(trailingWhitespace)?.[0] ?? '';
                }
                const edit = animate && piece.raw !== restoredChunk && !piece.raw.includes('\\')
                    ? { before: piece.raw, after: restoredChunk } : undefined;
                filled.push({ kind: 'text', raw: escapeMarkdownText(restoredChunk), edit });
                break;
            }
        }
    }
    return filled;
}

function createReplyRestorer(original, { parts, blockRanges, structure }, updateReply, shutdownSignal, characterDelayMs) {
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
        const trimmed = typeof text === 'string' ? text.replace(/\r\n?/g, '\n').trim() : '';
        if (textById.has(id)) {
            block.failureReason ??= '润色片段编号重复';
        }
        else {
            textById.set(id, trimmed);
            block.pending--;
            if (typeof text !== 'string') {
                block.failureReason ??= '润色片段正文必须是字符串';
            }
            else if (!trimmed) {
                block.failureReason ??= '润色片段正文为空';
            }
            else if (/[\u2028\u2029\0]/.test(text)) {
                block.failureReason ??= '润色片段正文包含无效字符';
            }
            else if (!canReflow && trimmed.includes('\n')) {
                block.failureReason ??= '需要保持单行的片段中出现了换行';
            }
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
        if (stopped || shutdownSignal.aborted || block.failureReason) {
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
        const failureReason = restored === block.original ? undefined : await structureFailure(assemble('raw', block, restored));
        if (failureReason) {
            block.failureReason ??= failureReason;
            return;
        }
        const framePieces = pieces.map(({ raw, edit }) => edit?.before ?? raw);
        let blockStructure;
        let displayed = block.original;
        for (const [index, { edit }] of pieces.entries()) {
            if (!edit) {
                continue;
            }
            for (const raw of characterSteps(edit.before, edit.after)) {
                if (framePieces[index] === raw) {
                    continue;
                }
                framePieces[index] = raw;
                blockStructure ??= markupStructure(await parseMarkup(block.original));
                const text = await formatMatchingStructure(framePieces.join(''), blockStructure);
                if (stopped || shutdownSignal.aborted || block.failureReason) {
                    return;
                }
                if (text !== undefined && text !== displayed) {
                    updateReply(assemble('text', block, text));
                    displayed = text;
                    await delay(characterDelayMs);
                }
            }
        }
        const text = await formatReplyForDisplay(restored, parseMarkup);
        if (!stopped && !shutdownSignal.aborted && !block.failureReason) {
            block.raw = restored;
            block.text = text;
            updateReply(assemble('text'));
        }
    }

    function assemble(field, replacing, replacement) {
        return blocks.map((block) => {
            if (block === replacing) {
                return replacement;
            }
            return block.failureReason ? block.original : (block[field] ?? block.original);
        }).join('') + tail;
    }

    async function structureFailure(markdown) {
        const actual = markupStructure(await parseMarkup(markdown));
        if (actual !== structure) {
            const before = structure.split(' ');
            const after = actual.split(' ');
            const difference = before.findIndex((token, index) => token !== after[index]);
            const index = difference < 0 ? before.length : difference;
            const expected = before[index] || '文末';
            const received = after[index] || '文末';
            return 'Markdown 结构发生变化（原稿 ' + expected + '，替换后 ' + received + '）';
        }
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

        // A late duplicate can invalidate a block that already contributed to another check.
        if (await structureFailure(assemble('raw'))) {
            let prefix = '';
            for (const block of blocks) {
                if (!block.failureReason && block.raw !== undefined) {
                    block.failureReason = await structureFailure(prefix + block.raw + original.slice(block.end));
                }
                prefix += block.failureReason ? block.original : (block.raw ?? block.original);
            }
        }
        const failures = blocks.filter((block) => block.failureReason)
            .map((block) => '第 ' + block.number + ' 段：' + block.failureReason);
        return { restored: assemble('raw'), text: assemble('text'), failures };
    }
}

module.exports = { prepareReply, createReplyRestorer };
