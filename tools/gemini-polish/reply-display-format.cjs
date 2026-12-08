const { parseMarkup } = require('./reply-markup.cjs');

const chinesePunctuation = '，。！？；：、';
const horizontalWhitespace = /^[ \t]*$/;
const openingEdge = new RegExp('^[ \\t' + chinesePunctuation + ']+');
const closingEdge = new RegExp('[ \\t' + chinesePunctuation + ']+$');
const emphasisWidths = new Map([['strongText', 2], ['emphasisText', 1]]);
const superscriptDigit = /[⁰¹²³⁴⁵⁶⁷⁸⁹]/u;
const doubleAsterisk = /(?<![\\*])(?:\*\*(?!\*)|\\\*\\\*(?!\\\*))/gu;

function formatEmphasis(text, events) {
    // Keep alternating text and formatting runs so each run can update its adjacent text.
    const runs = [{ raw: '' }];
    const bomLength = Number(text.startsWith('\uFEFF'));
    const scopeDepth = { image: 0, link: 0 };
    let cursor = 0;
    for (const [direction, { type, start, end }] of events) {
        if (Object.hasOwn(scopeDepth, type)) {
            scopeDepth[type] += direction === 'enter' ? 1 : -1;
            continue;
        }
        const width = emphasisWidths.get(type);
        if (width === undefined || scopeDepth.image || scopeDepth.link) {
            continue;
        }
        const opening = direction === 'enter';
        const markerStart = (opening ? start.offset - width : end.offset) + bomLength;
        const markerEnd = markerStart + width;
        const marker = text.slice(markerStart, markerEnd);
        const previousText = runs.at(-1);
        const previousRun = runs.at(-2);
        previousText.raw += text.slice(cursor, markerStart);
        if (previousRun?.opening === opening && horizontalWhitespace.test(previousText.raw)) {
            previousRun.raw += marker;
            previousText.raw = '';
        }
        else {
            runs.push({ raw: marker, opening }, { raw: '' });
        }
        cursor = markerEnd;
    }
    runs.at(-1).raw += text.slice(cursor);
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

function spaceInlineMarkup(text, events) {
    const bomLength = Number(text.startsWith('\uFEFF'));
    const scopeDepth = { image: 0, link: 0 };
    // Work from right to left so insertions preserve the remaining parser offsets.
    for (let index = events.length - 1; index >= 0; index--) {
        const [direction, { type, start, end }] = events[index];
        if (Object.hasOwn(scopeDepth, type)) {
            scopeDepth[type] += direction === 'exit' ? 1 : -1;
        }
        else if (type === 'codeText' && direction === 'exit' &&
            !scopeDepth.image && !scopeDepth.link) {
            const codeStart = start.offset + bomLength;
            const preceding = text[codeStart - 1];
            if (preceding && chinesePunctuation.includes(preceding)) {
                text = text.slice(0, codeStart) + ' ' + text.slice(codeStart);
            }
        }
        else if (type === 'codexAnnotation' && direction === 'exit') {
            const annotationEnd = end.offset + bomLength;
            const following = text.slice(annotationEnd);
            // Codex reads these adjacent forms as part of the annotation directive.
            if (/^(?:[A-Za-z]|\{.*?\}|\[.*?\])/.test(following)) {
                text = text.slice(0, annotationEnd) + ' ' + following;
            }
        }
    }
    return text;
}

function findProse(text, events, includeEmphasisMarkers) {
    const bomLength = Number(text.startsWith('\uFEFF'));
    const scopeDepth = { paragraph: 0, image: 0, link: 0 };
    const prose = [];
    for (const [direction, { type, start, end }] of events) {
        if (Object.hasOwn(scopeDepth, type)) {
            scopeDepth[type] += direction === 'enter' ? 1 : -1;
        }
        else if (direction === 'enter' && (type === 'data' || type === 'characterEscape' ||
            (includeEmphasisMarkers && (type === 'strongSequence' || type === 'emphasisSequence'))) &&
            scopeDepth.paragraph && !scopeDepth.image && !scopeDepth.link) {
            const startOffset = start.offset + bomLength;
            const endOffset = end.offset + bomLength;
            const previous = prose.at(-1);
            if (previous?.end === startOffset) {
                previous.end = endOffset;
            }
            else {
                prose.push({ start: startOffset, end: endOffset });
            }
        }
    }
    return prose;
}

function formatBoldPairs(text, events) {
    const boldPair = /(?<![\\*])\*\*(?!\*)([^*\r\n]+?)(?<!\\)\*\*(?!\*)/g;
    let result = '';
    let cursor = 0;
    for (const { start, end } of findProse(text, events, true)) {
        result += text.slice(cursor, start);
        result += text.slice(start, end).replace(boldPair, (match, content) => {
            const trimmed = content.trim();
            const quoted = /^「(\s*)([^「」]*?)(\s*)」$/.exec(trimmed);
            if (quoted?.[2]) {
                const [, leadingSpace, label, trailingSpace] = quoted;
                return '「' + leadingSpace + '**' + label + '**' + trailingSpace + '」';
            }
            return trimmed ? '**' + trimmed + '**' : match;
        });
        cursor = end;
    }
    return result + text.slice(cursor);
}

function findDoubleAsterisks(text, events) {
    return findProse(text, events, false).flatMap(({ start, end }) => Array.from(text.slice(start, end).matchAll(doubleAsterisk),
        (match) => ({ offset: start + match.index, length: match[0].length })));
}

async function formatReplyForDisplay(restored) {
    let events = await parseMarkup(restored);
    let text = formatBoldPairs(restored, events);
    if (text !== restored) {
        events = await parseMarkup(text);
    }
    const markers = findDoubleAsterisks(text, events);
    const bomLength = Number(text.startsWith('\uFEFF'));
    // Work from right to left to keep the offsets for earlier markers.
    for (let index = markers.length - 1; index > 0; index--) {
        const closing = markers[index];
        const closingEnd = closing.offset + closing.length;
        const opening = markers[index - 1];
        if (opening.length !== closing.length) {
            continue;
        }
        let content = text.slice(opening.offset + opening.length, closing.offset);
        let suffix;
        if (/[\p{P}\p{S}]/u.test(content.slice(-1)) && superscriptDigit.test(text.charAt(closingEnd))) {
            suffix = ' ';
        }
        else {
            const edge = content.match(closingEdge)?.[0];
            if (closing.length !== 2 || !edge) {
                continue;
            }
            suffix = edge.replace(/[ \t]/g, '');
            content = content.slice(0, -edge.length);
        }
        const corrected = text.slice(0, opening.offset) + '**' + content + '**' + suffix + text.slice(closingEnd);
        const correctedClosingEnd = opening.offset + 4 + content.length;
        const correctedEvents = await parseMarkup(corrected);
        if (!correctedEvents.some(([direction, { type, start, end }]) => direction === 'exit' && type === 'strong' &&
            start.offset + bomLength === opening.offset && end.offset + bomLength === correctedClosingEnd)) {
            continue;
        }
        text = corrected;
        events = correctedEvents;
        index--;
    }
    const formatted = formatEmphasis(text, events);
    return spaceInlineMarkup(formatted, formatted === text ? events : await parseMarkup(formatted));
}

module.exports = { formatReplyForDisplay };
