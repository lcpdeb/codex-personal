const { isDeepStrictEqual } = require('node:util');

const linkLineNumber = /\((?:line[ \t]+\d+|第[ \t]*\d+[ \t]*行)\)(?=[ \t]*$)/i;
const chinesePunctuation = '，。！？；：、';
const horizontalWhitespace = /^[ \t]*$/;
const openingEdge = new RegExp('^[ \\t' + chinesePunctuation + ']+');
const closingEdge = new RegExp('[ \\t' + chinesePunctuation + ']+$');
const textContainers = new Set([
    'paragraph', 'atxHeadingText', 'setextHeadingText', 'tableContent',
    'labelText', 'strongText', 'emphasisText', 'strikethroughText'
]);
const inlineProtection = new Map([['codeText', { syntax: 'CODE' }], ['link', { syntax: 'LINK' }]]);
const emphasisWidths = new Map([['strongText', 2], ['emphasisText', 1]]);
const literalTextToken = /^(?:data$|escapeMarker$|character(?:Escape|Reference))/;
const placeholderSeparator = /(⟦[^⟦⟧]*⟧)/u;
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
    return events.filter(([, { type }]) => !literalTextToken.test(type))
        .map(([direction, { type }]) => direction + ':' + type).join(' ');
}

async function prepareReply(original) {
    const events = await parseMarkup(original);
    const parts = collectSpans(original, events).sort(byStart).map((span) => {
        if (span.kind === 'text') {
            const raw = original.slice(span.start, span.end);
            return { ...span, kind: 'fragment', template: [{ kind: 'text', raw }], draftText: raw, paragraph: false };
        }
        return span;
    });
    const draft = [];
    for (const part of parts) {
        if (part.kind === 'fragment' && part.draftText !== undefined) {
            part.id = draft.length + 1;
            draft.push({ id: part.id, text: part.draftText });
        }
    }
    return { draft, parts, structure: markupStructure(events) };
}

function collectSpans(original, events) {
    const bomLength = Number(original.startsWith('\uFEFF'));
    const offsetOf = ({ offset }) => offset + bomLength;
    const spans = [];
    const parents = [];
    const editableLinkEnds = new WeakMap();
    let paragraph;
    for (const [direction, token] of events) {
        const { type } = token;
        const start = offsetOf(token.start);
        const end = offsetOf(token.end);
        if (direction === 'enter') {
            if (type === 'paragraph') {
                paragraph = [];
            }
            else if (type === 'labelText' && !paragraph && !parents.some(isImage)) {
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
        if (type === 'paragraph') {
            spans.push(prepareParagraph(original, { start, end, spans: paragraph }));
            paragraph = undefined;
            continue;
        }
        const width = emphasisWidths.get(type);
        const protection = paragraph && (token.polishProtection ?? inlineProtection.get(type));
        const prose = type === 'data' && textContainers.has(parents.at(-1)?.type);
        if (!(width || protection || prose) || parents.some(isImage)) {
            continue;
        }
        const link = parents.findLast((parent) => parent.type === 'link');
        const editableEnd = link ? editableLinkEnds.get(link) : end;
        if (editableEnd === undefined) {
            continue;
        }
        const target = paragraph ?? spans;
        if (width) {
            target.push({ kind: 'literal', start: start - width, end: start, opening: true },
                { kind: 'literal', start: end, end: end + width, opening: false });
        }
        else if (protection) {
            target.push({ kind: 'literal', start, end, ...protection });
        }
        else {
            const source = original.slice(start, Math.min(end, editableEnd));
            const text = source.trim();
            if (/\p{L}/u.test(text) || (paragraph && text.includes('。'))) {
                const textStart = start + source.indexOf(text);
                target.push({ kind: 'text', start: textStart, end: textStart + text.length });
            }
        }
    }
    return spans;
}

function* sourcePieces(original, spans, cursor = 0, end = original.length) {
    for (const { start, end: spanEnd, ...piece } of spans) {
        yield { kind: 'literal', raw: original.slice(cursor, start) };
        yield { ...piece, raw: original.slice(start, spanEnd) };
        cursor = spanEnd;
    }
    yield { kind: 'literal', raw: original.slice(cursor, end) };
}

function prepareParagraph(original, { spans, start, end }) {
    const template = [{ kind: 'text', raw: '' }];
    const placeholderCounts = new Map();
    for (const piece of sourcePieces(original, spans.sort(byStart), start, end)) {
        const { raw, kind, syntax = 'MARKUP', opening, preserveBlankSlots } = piece;
        const slot = template.at(-1);
        if (kind === 'text') {
            slot.kind = 'text';
            slot.raw += raw;
        }
        else if (horizontalWhitespace.test(raw)) {
            slot.raw += raw;
        }
        else {
            if (preserveBlankSlots && horizontalWhitespace.test(slot.raw)) {
                slot.kind = 'fixedSpace';
            }
            const number = (placeholderCounts.get(syntax) ?? 0) + 1;
            placeholderCounts.set(syntax, number);
            const placeholder = '⟦' + syntax + '_' + number + '⟧';
            template.push({ kind: 'protected', raw, opening, placeholder }, {
                kind: preserveBlankSlots ? 'fixedSpace' : 'text',
                raw: ''
            });
        }
    }
    const prose = spans.filter((span) => span.kind === 'text');
    const eligible = (prose.length || spans.some((span) => span.onlyAnnotationOnLine)) &&
        !prose.some(({ start, end }) => placeholderBracket.test(original.slice(start, end)));
    const draftText = eligible
        ? template.map((piece) => piece.kind === 'protected' ? piece.placeholder : piece.raw).join('')
        : undefined;
    return { kind: 'fragment', start, end, template, draftText, paragraph: true };
}

function fillPiece(part, textById) {
    if (part.kind === 'literal') {
        return [part];
    }
    const { id, template, draftText, paragraph } = part;
    const text = textById.get(id);
    if (text === undefined || text === draftText) {
        return template;
    }
    const chunks = paragraph ? text.split(placeholderSeparator) : [text];
    if (chunks.length !== template.length) {
        return template;
    }
    const filled = [];
    for (const [index, piece] of template.entries()) {
        const chunk = chunks[index];
        switch (piece.kind) {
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
            case 'text':
                if (paragraph && (placeholderBracket.test(chunk) ||
                    !isDeepStrictEqual(piece.raw.match(numberPattern), chunk.match(numberPattern)))) {
                    return template;
                }
                filled.push({ kind: 'text', raw: escapeMarkdownText(chunk) });
                break;
        }
    }
    return filled;
}

function formatEmphasis(pieces) {
    // Keep alternating text and formatting runs so each run can update its adjacent text.
    const runs = [{ raw: '' }];
    for (const { raw, opening } of pieces) {
        const previousText = runs.at(-1);
        const previousRun = runs.at(-2);
        if (opening === undefined) {
            previousText.raw += raw;
        }
        else if (previousRun?.opening === opening && horizontalWhitespace.test(previousText.raw)) {
            previousRun.raw += raw;
            previousText.raw = '';
        }
        else {
            runs.push({ raw, opening }, { raw: '' });
        }
    }
    for (let index = 1; index < runs.length; index += 2) {
        const run = runs[index];
        const inside = runs[index + (run.opening ? 1 : -1)];
        inside.raw = inside.raw.replace(run.opening ? openingEdge : closingEdge, (match) => {
            const punctuation = match.replace(/[ \t]/g, '');
            run.raw = run.opening ? punctuation + run.raw : run.raw + punctuation;
            return '';
        });
    }
    return runs.map(({ raw }) => raw).join('');
}

function spaceInlineCode(text, events) {
    const bomLength = Number(text.startsWith('\uFEFF'));
    const scopeDepth = { paragraph: 0, image: 0, link: 0 };
    // Work from right to left so insertions preserve the remaining parser offsets.
    for (let index = events.length - 1; index >= 0; index--) {
        const [direction, { type, start }] = events[index];
        if (Object.hasOwn(scopeDepth, type)) {
            scopeDepth[type] += direction === 'exit' ? 1 : -1;
        }
        else if (type === 'codeText' && direction === 'exit' &&
            !scopeDepth.image && !(scopeDepth.paragraph && scopeDepth.link)) {
            const codeStart = start.offset + bomLength;
            const preceding = text[codeStart - 1];
            if (preceding && chinesePunctuation.includes(preceding)) {
                text = text.slice(0, codeStart) + ' ' + text.slice(codeStart);
            }
        }
    }
    return text;
}

async function restoreReply(original, { draft, parts, structure }, polished) {
    if (!Array.isArray(polished) || polished.length !== draft.length) {
        return { failureReason: '润色稿必须返回与原稿数量相同的文字片段' };
    }
    const textById = new Map(draft.map(({ id }) => [id, null]));
    for (const fragment of polished) {
        const text = fragment?.text;
        const trimmed = typeof text === 'string' ? text.trim() : '';
        if (!trimmed || textById.get(fragment.id) !== null || /[\r\n\u2028\u2029\0]/.test(text)) {
            return { failureReason: '润色稿含有无效或重复的片段编号，或片段正文不是单行纯文本' };
        }
        textById.set(fragment.id, trimmed);
    }
    const pieces = Array.from(sourcePieces(original, parts)).flatMap((piece) => fillPiece(piece, textById));
    const formatted = formatEmphasis(pieces);
    const events = await parseMarkup(formatted);
    const text = spaceInlineCode(formatted, events);
    const finalEvents = text === formatted ? events : await parseMarkup(text);
    return markupStructure(finalEvents) === structure
        ? { text }
        : { failureReason: '润色稿改变了原稿的 Markdown 结构' };
}

module.exports = { prepareReply, restoreReply };
