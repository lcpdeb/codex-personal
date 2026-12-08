const horizontalWhitespace = /^[ \t]*$/;
const leadingWhitespace = /^[ \t]+/;
const trailingWhitespace = /[ \t]+$/;
const inlineContainers = new Set(['paragraph', 'atxHeadingText', 'setextHeadingText', 'tableContent']);
const textContainers = new Set([...inlineContainers, 'strongText', 'emphasisText', 'strikethroughText']);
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
const isProtectedInline = (token) => token.type === 'image' || token.type === 'link';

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
    const { spans, blockEnds } = await extractMarkup(original);
    const parts = [];
    for (const span of spans.sort(byStart)) {
        const { start, end } = span;
        if (span.codeBlock) {
            const previous = parts.at(-1);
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
                parts.push({ kind: 'literal', start, end, draftText: placeholder, template: [{ raw: '' }, codeBlock, { raw: '' }] });
            }
        }
        else if (span.kind === 'fragment') {
            const { listItemPrefixStart, ...fragment } = span;
            const part = preparePolishFragment(fragment);
            if (listItemPrefixStart !== undefined) {
                part.listItemPrefix = original.slice(listItemPrefixStart, part.start);
                part.start = listItemPrefixStart;
            }
            parts.push(part);
        }
        else if (span.kind === 'text') {
            const raw = original.slice(start, end);
            parts.push({ ...span, kind: 'fragment', template: [{ raw }], draftText: raw });
        }
        else {
            parts.push(span);
        }
    }
    const draft = [];
    const hasEditableText = parts.some((part) => part.kind === 'fragment' && part.draftText !== undefined);
    for (const part of parts) {
        if (hasEditableText && part.draftText !== undefined) {
            part.id = draft.length + 1;
            draft.push({ id: part.id, text: (part.listItemPrefix ?? '') + part.draftText });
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

async function extractMarkup(original) {
    const events = await parseMarkup(original);
    const bomLength = Number(original.startsWith('\uFEFF'));
    const offsetOf = ({ offset }) => offset + bomLength;
    const spans = [];
    const blockEnds = [];
    const parents = [];
    let orderedListPrefix;
    let inlineSpans;
    let inlineCodeText = '';
    for (const [direction, token, context] of events) {
        const { type } = token;
        const isTableCell = type === 'tableContent';
        const isInlineContainer = inlineContainers.has(type);
        const start = offsetOf(token.start);
        const end = offsetOf(token.end);
        if (direction === 'enter') {
            if (isInlineContainer) {
                inlineSpans = [];
            }
            else if (type === 'codeText') {
                inlineCodeText = '';
            }
            parents.push(token);
            continue;
        }

        parents.pop();
        if (type === 'listItemPrefix' && parents.at(-1)?.type === 'listOrdered') {
            orderedListPrefix = { start, end };
        }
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
            spans.push({ kind: 'literal', start, end, syntax: 'CODE', codeBlock: true });
            continue;
        }
        if (isInlineContainer) {
            const canReflow = type === 'paragraph' && !parents.some((parent) => paragraphContainers.has(parent.type));
            if (inlineSpans.length) {
                for (const part of collectInlineFragments(original, { start, end, spans: inlineSpans, canReflow, isTableCell })) {
                    if (type === 'paragraph' && part.start === orderedListPrefix?.end) {
                        part.listItemPrefixStart = orderedListPrefix.start;
                    }
                    spans.push(part);
                }
            }
            inlineSpans = undefined;
            continue;
        }
        const emphasisSyntax = emphasisSyntaxByTokenType.get(type);
        const protection = inlineSpans && (token.polishProtection ?? inlineProtection.get(type));
        const prose = type === 'data' && textContainers.has(parents.at(-1)?.type);
        // Keep link labels and image contents inside their complete protected Markdown.
        if (!(emphasisSyntax || protection || prose) || parents.some(isProtectedInline)) {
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
            const source = original.slice(start, end);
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
            // Keep each table cell as one fragment while preserving its other inline syntax.
            fragmentPieces.push({ ...piece, syntax: 'MARKUP' });
            continue;
        }
        // Unrecognized Markdown stays in the original between editable fragments.
        if (fragmentPieces.length) {
            yield createInlineFragment(fragmentPieces, canReflow, isTableCell);
            fragmentPieces = [];
        }
    }
    if (fragmentPieces.length) {
        yield createInlineFragment(fragmentPieces, canReflow, isTableCell);
    }
}

function createInlineFragment(pieces, canReflow, isTableCell) {
    // Whitespace at a fragment boundary stays with the surrounding original.
    while (pieces.at(-1).kind === 'literal' && !pieces.at(-1).syntax) {
        pieces.pop();
    }
    return { kind: 'fragment', start: pieces[0].start, end: pieces.at(-1).end, pieces, canReflow, isTableCell };
}

function preparePolishFragment({ pieces, ...part }) {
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
    return { ...part, template, draftText, codeCount: placeholderCounts.get('CODE') ?? 0 };
}

async function displaySections(markdown) {
    const { spans } = await extractMarkup(markdown);
    const sections = [[]];
    for (const part of sourcePieces(markdown, spans.sort(byStart))) {
        const animatable = part.kind === 'fragment' || part.kind === 'text';
        const pieces = part.kind === 'fragment' ? part.pieces : [part];
        const runs = [];
        for (const piece of pieces) {
            const isText = animatable && !piece.syntax;
            const previous = runs.at(-1);
            if (isText && previous?.isText) {
                previous.raw += piece.raw;
            }
            else {
                runs.push({ raw: piece.raw, isText });
            }
        }
        const displayPieces = runs.map(({ raw, isText }) => ({
            raw,
            chars: isText
                ? Array.from(graphemes.segment(raw), ({ segment }) => segment) : []
        }));
        if (part.isTableCell) {
            sections.push([]);
        }
        sections.at(-1).push(...displayPieces);
    }
    return sections;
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
    const { id, template, draftText, listItemPrefix = '' } = part;
    let text = textById.get(id);
    if (text === undefined) {
        return { text: part.raw };
    }
    if (listItemPrefix) {
        const returnedPrefix = /^\d{1,9}[.)][ \t]+/.exec(text)?.[0];
        if (returnedPrefix?.trimEnd() !== listItemPrefix.trimEnd()) {
            return { failureReason: '列表项编号与原稿不一致：应以 ' + listItemPrefix.trimEnd() + ' 开头' };
        }
        text = text.slice(returnedPrefix.length);
    }
    if (text === draftText) {
        return { text: listItemPrefix + template.map((piece) => piece.draftRaw ?? piece.raw).join('') };
    }
    const chunks = text.split(placeholderSeparator);
    const numberedMarkers = new Map(template.filter(({ placeholder }) =>
        placeholder && numberedPlaceholder.test(placeholder)).map((piece) => [piece.placeholder, piece]));
    const missingLinks = new Set(template.filter(({ syntax }) => syntax === 'LINK').map(({ placeholder }) => placeholder));
    let restoredText = '';
    for (const [index, chunk] of chunks.entries()) {
        if (index % 2) {
            const saved = numberedMarkers.get(chunk);
            let raw = saved?.raw ?? emphasisMarkers.get(chunk);
            if (chunk.startsWith(inlineCodeMarker)) {
                raw = restoreInlineCode(chunk);
            }
            if (raw === undefined) {
                return { failureReason: '无法回填占位符 ' + chunk };
            }
            if (saved?.codeBlock && !/^[ \t]*[\r\n]/.test(raw) && restoredText) {
                raw = '\n\n' + raw;
            }
            missingLinks.delete(chunk);
            restoredText += raw;
            continue;
        }

        if (chunk.includes(inlineCodeMarker)) {
            return { failureReason: '行内代码占位符 ⟦CODE⟧ 未配对' };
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
        restoredText += restoredChunk;
    }
    if (missingLinks.size) {
        return { failureReason: '缺少链接占位符 ' + [...missingLinks].join('、') };
    }
    return { text: text ? listItemPrefix + restoredText : part.raw };
}

function restoreBlock(original, { parts, start, end }, textById) {
    let text = '';
    for (const part of sourcePieces(original, parts, start, end)) {
        const restored = fillPiece(part, textById);
        if (restored.failureReason) {
            return restored;
        }
        text += restored.text;
    }
    return { text };
}

module.exports = { prepareReply, restoreBlock, parseMarkup, displaySections, markupStructure };
