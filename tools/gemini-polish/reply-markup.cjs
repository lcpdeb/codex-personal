const annotationLine = /^[ \t]*:codex-annotation\{index="\d+"(?:[ \t]+id="[^"\r\n]+")?\}[ \t]*(?=\r?$)/gm;
const linkLineNumber = /\((?:line[ \t]+\d+|第[ \t]*\d+[ \t]*行)\)(?=[ \t]*$)/i;
const chinesePunctuation = '，。！？；：、';
const leadingEmphasisEdge = new RegExp('^[ \\t' + chinesePunctuation + ']+');
const trailingEmphasisEdge = new RegExp('[ \\t' + chinesePunctuation + ']+$');
const textContainers = new Set([
    'paragraph', 'atxHeadingText', 'setextHeadingText', 'tableContent',
    'labelText', 'strongText', 'emphasisText', 'strikethroughText'
]);
const literalTextTokens = new Set([
    'data', 'characterEscape', 'escapeMarker', 'characterEscapeValue',
    'characterReference', 'characterReferenceMarker', 'characterReferenceMarkerNumeric',
    'characterReferenceMarkerHexadecimal', 'characterReferenceValue', 'characterReferenceMarkerSemi'
]);
const placeholderSeparator = /(⟦[^⟦⟧]*⟧)/u;
const placeholderBracket = /[⟦⟧]/u;
const numberPattern = /[+\-−]?\p{Nd}+(?:[.,，．]\p{Nd}+)*(?:[eE][+\-−]?\p{Nd}+)?[%％]?/gu;

function escapeMarkdownText(text)
{
    return text.replace(/[!-/:-@[-`{-~]/g, '\\$&');
}

async function parseMarkup(text)
{
    const { parse, postprocess, preprocess } = await import('micromark');
    const { gfm } = await import('micromark-extension-gfm');
    return postprocess(parse({ extensions: [gfm()] }).document().write(preprocess()(text, undefined, true)));
}

function markupStructure(events)
{
    return events
        .filter(([, { type }]) => !literalTextTokens.has(type))
        .map(([direction, { type }]) => direction + ':' + type)
        .join(' ');
}

function prepareParagraph(original, paragraph, annotations)
{
    const editableParts = paragraph.parts.filter(({ link }) => !link);
    const textParts = editableParts.filter(({ text }) => text !== undefined);
    const emphasisMarkers = editableParts.filter(({ opening }) => opening !== undefined)
        .sort((first, second) => first.start - second.start);
    const part = { start: paragraph.start, end: paragraph.end, emphasisMarkers };
    const hasAnnotation = annotations.some((match) =>
        paragraph.start < match.index + match[0].length && match.index < paragraph.end);
    if ((!hasAnnotation && textParts.length === 0) || textParts.some(({ text }) => placeholderBracket.test(text)))
    {
        return part;
    }

    const placeholders = [];
    const countByKind = { CODE: 0, LINK: 0, MARKUP: 0 };
    const protect = (raw, kind, opening) =>
    {
        placeholders.push({ raw, opening });
        countByKind[kind]++;
        return '⟦' + kind + '_' + countByKind[kind] + '⟧';
    };
    const appendGap = (start, end) =>
    {
        // Keep annotation lines and their line breaks in the protected Markdown gaps.
        const raw = original.slice(start, end);
        return /^[ \t]*$/.test(raw) ? raw : protect(raw, 'MARKUP');
    };
    const spans = [...editableParts, ...paragraph.protectedParts].sort((first, second) => first.start - second.start);
    let text = '';
    let copiedUntil = paragraph.start;
    for (const span of spans)
    {
        text += appendGap(copiedUntil, span.start);
        text += span.text ?? protect(original.slice(span.start, span.end), span.kind ?? 'MARKUP', span.opening);
        copiedUntil = span.end;
    }
    text += appendGap(copiedUntil, paragraph.end);
    return { ...part, text, placeholders };
}

async function prepareReply(original)
{
    const events = await parseMarkup(original);
    const bomLength = original.charCodeAt(0) === 0xfeff ? 1 : 0;
    const annotations = [...original.matchAll(annotationLine)];
    const parents = [];
    const inlineLinks = new Set();
    const labelLineNumbers = new Map();
    const ranges = [];
    const paragraphs = [];
    let paragraph;
    let imageDepth = 0;
    for (const [direction, token] of events)
    {
        const { type } = token;
        const start = token.start.offset + bomLength;
        const end = token.end.offset + bomLength;
        if (direction === 'enter')
        {
            if (type === 'paragraph')
            {
                paragraph = { start, end, parts: [], protectedParts: [] };
                paragraphs.push(paragraph);
            }
            if (type === 'image')
            {
                imageDepth++;
            }
            if (type === 'resource' && parents.at(-1)?.type === 'link')
            {
                inlineLinks.add(parents.at(-1));
            }
            if (type === 'labelText')
            {
                const lineNumber = linkLineNumber.exec(original.slice(start, end));
                if (lineNumber)
                {
                    labelLineNumbers.set(token, start + lineNumber.index);
                }
            }
            parents.push(token);
            continue;
        }

        parents.pop();
        if (type === 'paragraph')
        {
            paragraph = undefined;
        }
        if (type === 'image')
        {
            imageDepth--;
        }
        if (imageDepth > 0 || annotations.some((match) => start < match.index + match[0].length && match.index < end))
        {
            continue;
        }

        if (paragraph && (type === 'link' || (type === 'codeText' && !parents.some((parent) => parent.type === 'link'))))
        {
            paragraph.protectedParts.push({ start, end, kind: type === 'link' ? 'LINK' : 'CODE' });
        }

        const currentRanges = paragraph?.parts ?? ranges;
        if (type === 'data' && textContainers.has(parents.at(-1)?.type))
        {
            const label = parents.findLast((parent) => parent.type === 'labelText');
            const endOfText = Math.min(end, labelLineNumbers.get(label) ?? end);
            const source = original.slice(start, endOfText);
            const text = source.trim();
            if ((/\p{L}/u.test(text) || (paragraph && text.includes('。'))) && !/[\r\n]/.test(text))
            {
                const textStart = start + source.length - source.trimStart().length;
                const link = parents.findLast((parent) => parent.type === 'link');
                currentRanges.push({ start: textStart, end: textStart + text.length, text, link });
            }
        }
        else if (type === 'strongText' || type === 'emphasisText')
        {
            const markerLength = type === 'strongText' ? 2 : 1;
            const link = parents.findLast((parent) => parent.type === 'link');
            currentRanges.push(
                { start: start - markerLength, end: start, opening: true, link },
                { start: end, end: end + markerLength, opening: false, link }
            );
        }
    }

    for (const paragraphRange of paragraphs)
    {
        ranges.push(prepareParagraph(original, paragraphRange, annotations));
    }

    const draft = [];
    const parts = ranges
        .filter(({ link }) => !link || inlineLinks.has(link))
        .sort((first, second) => first.start - second.start);
    for (const part of parts)
    {
        if (part.text !== undefined)
        {
            part.id = draft.length + 1;
            draft.push({ id: part.id, text: part.text });
        }
    }
    return { draft, parts, structure: markupStructure(events) };
}

async function formatReply(text, emphasisMarkers)
{
    let formatted = '';
    let copiedUntil = 0;
    for (let first = 0; first < emphasisMarkers.length;)
    {
        const marker = emphasisMarkers[first];
        let afterRun = first + 1;
        // Adjacent delimiters such as *** move the punctuation past the entire run.
        while (afterRun < emphasisMarkers.length && emphasisMarkers[afterRun].opening === marker.opening &&
            /^[ \t]*$/.test(text.slice(emphasisMarkers[afterRun - 1].end, emphasisMarkers[afterRun].start)))
        {
            afterRun++;
        }
        const runEnd = emphasisMarkers[afterRun - 1].end;
        const preceding = text.slice(copiedUntil, marker.start);
        let trailingPunctuation = '';
        copiedUntil = runEnd;
        if (marker.opening)
        {
            const edge = leadingEmphasisEdge.exec(text.slice(runEnd, emphasisMarkers[afterRun]?.start))?.[0] ?? '';
            formatted += preceding + edge.replace(/[ \t]/g, '');
            copiedUntil += edge.length;
        }
        else
        {
            const edge = trailingEmphasisEdge.exec(preceding)?.[0] ?? '';
            formatted += preceding.slice(0, preceding.length - edge.length);
            trailingPunctuation = edge.replace(/[ \t]/g, '');
        }
        for (const delimiter of emphasisMarkers.slice(first, afterRun))
        {
            formatted += text.slice(delimiter.start, delimiter.end);
        }
        formatted += trailingPunctuation;
        first = afterRun;
    }
    formatted += text.slice(copiedUntil);

    const events = await parseMarkup(formatted);
    const annotations = [...formatted.matchAll(annotationLine)];
    const bomLength = formatted.charCodeAt(0) === 0xfeff ? 1 : 0;
    // Insert spaces from right to left so later edits cannot shift earlier offsets.
    let insertedSpace = false;
    let imageDepth = 0;
    let linkDepth = 0;
    let inParagraph = false;
    for (let index = events.length - 1; index >= 0; index--)
    {
        const [direction, { type, start }] = events[index];
        if (type === 'paragraph')
        {
            inParagraph = direction === 'exit';
        }
        if (type === 'image')
        {
            imageDepth += direction === 'exit' ? 1 : -1;
        }
        if (type === 'link')
        {
            linkDepth += direction === 'exit' ? 1 : -1;
        }
        if (imageDepth === 0 && direction === 'exit' && type === 'codeText' &&
            (!inParagraph || linkDepth === 0))
        {
            const codeStart = start.offset + bomLength;
            if (codeStart > 0 && chinesePunctuation.includes(formatted[codeStart - 1]) &&
                !annotations.some((match) => codeStart >= match.index && codeStart < match.index + match[0].length))
            {
                formatted = formatted.slice(0, codeStart) + ' ' + formatted.slice(codeStart);
                insertedSpace = true;
            }
        }
    }
    return { text: formatted, structure: markupStructure(insertedSpace ? await parseMarkup(formatted) : events) };
}

function restoreParagraph(part, text, originalParagraph)
{
    const before = part.text.split(placeholderSeparator);
    const after = text.split(placeholderSeparator);
    if (before.length !== after.length)
    {
        return;
    }

    let restored = '';
    const emphasisMarkers = [];
    for (let index = 0; index < before.length; index++)
    {
        if (index % 2 === 1)
        {
            if (before[index] !== after[index])
            {
                return;
            }
            const { raw, opening } = part.placeholders[(index - 1) / 2];
            if (opening !== undefined)
            {
                emphasisMarkers.push({ opening, start: restored.length, end: restored.length + raw.length });
            }
            restored += raw;
        }
        else
        {
            if (placeholderBracket.test(after[index]) ||
                JSON.stringify(before[index].match(numberPattern)) !== JSON.stringify(after[index].match(numberPattern)))
            {
                return;
            }
            restored += escapeMarkdownText(after[index]);
        }
    }
    const originalAnnotations = originalParagraph.match(annotationLine);
    if (originalAnnotations &&
        JSON.stringify(originalAnnotations) !== JSON.stringify(restored.match(annotationLine)))
    {
        return;
    }
    return { text: restored, emphasisMarkers };
}

async function restoreReply(original, { draft, parts, structure }, polished)
{
    if (!Array.isArray(polished) || polished.length !== draft.length)
    {
        return { failureReason: '润色稿必须返回与原稿数量相同的文字片段' };
    }

    const textById = new Map();
    for (const fragment of polished)
    {
        const { id, text } = fragment ?? {};
        if (!Number.isInteger(id) || id < 1 || id > draft.length || textById.has(id) ||
            typeof text !== 'string' || !text.trim() || /[\r\n\u2028\u2029\0]/.test(text))
        {
            return { failureReason: '润色稿含有无效或重复的片段编号，或片段正文不是单行纯文本' };
        }
        textById.set(id, text.trim());
    }

    let restored = '';
    let copiedUntil = 0;
    const emphasisMarkers = [];
    for (const part of parts)
    {
        restored += original.slice(copiedUntil, part.start);
        if (part.emphasisMarkers)
        {
            const originalParagraph = original.slice(part.start, part.end);
            const text = textById.get(part.id);
            const paragraph = text === part.text ? undefined : restoreParagraph(part, text, originalParagraph);
            if (paragraph === undefined)
            {
                const paragraphOffset = restored.length - part.start;
                for (const { opening, start, end } of part.emphasisMarkers)
                {
                    emphasisMarkers.push({ opening, start: paragraphOffset + start, end: paragraphOffset + end });
                }
                restored += originalParagraph;
            }
            else
            {
                for (const { opening, start, end } of paragraph.emphasisMarkers)
                {
                    emphasisMarkers.push({ opening, start: restored.length + start, end: restored.length + end });
                }
                restored += paragraph.text;
            }
        }
        else if (part.id === undefined)
        {
            emphasisMarkers.push({ opening: part.opening, start: restored.length, end: restored.length + part.end - part.start });
            restored += original.slice(part.start, part.end);
        }
        else
        {
            const text = textById.get(part.id);
            // Treat model output as text even when it contains Markdown punctuation.
            restored += text === part.text ? part.text : escapeMarkdownText(text);
        }
        copiedUntil = part.end;
    }

    const formatted = await formatReply(restored + original.slice(copiedUntil), emphasisMarkers);
    if (formatted.structure !== structure)
    {
        return { failureReason: '润色稿改变了原稿的 Markdown 结构' };
    }
    return { text: formatted.text };
}

module.exports = { prepareReply, restoreReply };
