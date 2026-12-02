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
// A pair is one protected piece. A lone CODE marker stays in the text and fails validation.
const placeholderSeparator = /(⟦CODE⟧[\s\S]*?⟦CODE⟧|⟦(?!CODE⟧)[^⟦⟧]*⟧)/u;
const placeholderBracket = /[⟦⟧]/u;
const numberPattern = /[+\-−]?\p{Nd}+(?:[.,，．]\p{Nd}+)*(?:[eE][+\-−]?\p{Nd}+)?[%％]?/gu;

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
    const previewEndsById = new Map();
    let partEnd = 0;
    let lastId;
    for (const end of blockEnds) {
        while (parts[partEnd]?.end <= end) {
            lastId = parts[partEnd++].id ?? lastId;
        }
        // A fragment can span a paragraph and the code block that follows it.
        if (lastId !== undefined && !(parts[partEnd]?.start < end)) {
            previewEndsById.set(lastId, { end, partEnd });
            lastId = undefined;
        }
    }
    return { draft, parts, previewEndsById, structure: markupStructure(events) };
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

function fillPiece(part, textById) {
    if (part.kind === 'literal') {
        return [part];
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
        return template;
    }
    const filled = [];
    for (const [index, piece] of template.entries()) {
        const chunk = template[index + 1]?.codeBlock ? chunks[index].trimEnd() : chunks[index];
        switch (piece.kind) {
            case 'inlineCode':
                if (!chunk.startsWith(inlineCodeMarker)) {
                    return template;
                }
                // The model can read the code. Only the original Markdown is written back.
                filled.push(piece);
                break;
            case 'protected':
                if (chunk !== piece.placeholder) {
                    return template;
                }
                filled.push(piece);
                break;
            case 'fixedSpace':
                if (!horizontalWhitespace.test(chunk)) {
                    return template;
                }
                filled.push(piece);
                break;
            case 'text': {
                if (paragraph && (placeholderBracket.test(chunk) ||
                    !isDeepStrictEqual(piece.raw.match(numberPattern), chunk.match(numberPattern)))) {
                    return template;
                }
                let restoredChunk = chunk || piece.codeSeparator || '';
                if (piece.preserveLeadingSpace && !leadingWhitespace.test(restoredChunk)) {
                    const originalSpace = piece.raw.match(leadingWhitespace)?.[0] ?? '';
                    restoredChunk = originalSpace + restoredChunk;
                }
                if (piece.preserveTrailingSpace && !trailingWhitespace.test(restoredChunk)) {
                    restoredChunk += piece.raw.match(trailingWhitespace)?.[0] ?? '';
                }
                filled.push({ kind: 'text', raw: escapeMarkdownText(restoredChunk) });
                break;
            }
        }
    }
    return filled;
}

function createReplyRestorer(original, { draft, parts, previewEndsById, structure }, sendPreview) {
    const textById = new Map(draft.map(({ id }) => [id, null]));
    const reflowFragmentIds = new Set(parts.filter((part) => part.canReflow).map((part) => part.id));
    let nextId = 1;
    let previewed = { end: 0, partEnd: 0 };
    return { addFragment, finish };

    async function addFragment(fragment) {
        const text = fragment?.text;
        const trimmed = typeof text === 'string' ? text.replace(/\r\n?/g, '\n').trim() : '';
        if (!trimmed || textById.get(fragment.id) !== null || /[\u2028\u2029\0]/.test(text)) {
            return '润色稿含有无效或重复的片段编号，或片段正文无效';
        }
        if (trimmed.includes('\n') && !reflowFragmentIds.has(fragment.id)) {
            return '润色稿在需要保持单行的片段中加入了换行';
        }
        textById.set(fragment.id, trimmed);
        let ready;
        while (typeof textById.get(nextId) === 'string') {
            ready = previewEndsById.get(nextId++) ?? ready;
        }
        if (ready) {
            const blockParts = parts.slice(previewed.partEnd, ready.partEnd);
            const restored = fillParts(blockParts, previewed.end, ready.end);
            sendPreview(await formatReplyForDisplay(restored, parseMarkup));
            previewed = ready;
        }
    }

    async function finish() {
        if (nextId <= draft.length) {
            return { failureReason: '润色稿必须返回与原稿数量相同的文字片段' };
        }
        const restored = fillParts(parts, 0, original.length);
        const events = await parseMarkup(restored);
        if (markupStructure(events) !== structure) {
            return { restored, failureReason: '润色稿改变了原稿的 Markdown 结构' };
        }
        return { restored, text: await formatReplyForDisplay(restored, parseMarkup) };
    }

    function fillParts(blockParts, start, end) {
        const pieces = Array.from(sourcePieces(original, blockParts, start, end)).flatMap((piece) => fillPiece(piece, textById));
        return pieces.map(({ raw }) => raw).join('');
    }
}

module.exports = { prepareReply, createReplyRestorer };
