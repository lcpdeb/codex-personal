const { randomBytes } = require('node:crypto');

const annotationLine = /^[ \t]*:codex-annotation\{index="\d+"(?:[ \t]+id="[^"\r\n]+")?\}[ \t]*(?=\r?$)/gm;

async function parseMarkup(text)
{
    const { parse, postprocess, preprocess } = await import('micromark');
    const events = postprocess(parse().document().write(preprocess()(text, undefined, true)));
    const bomLength = text.charCodeAt(0) === 0xfeff ? 1 : 0;
    const blocks = [];
    const links = [];
    let link;
    let imageDepth = 0;
    for (const [direction, { type, start, end }] of events)
    {
        if (type === 'image')
        {
            imageDepth += direction === 'enter' ? 1 : -1;
            continue;
        }
        if (imageDepth > 0)
        {
            continue;
        }
        if (direction === 'enter')
        {
            if (type === 'link')
            {
                link = {};
            }
            continue;
        }

        if (type === 'codeFenced')
        {
            const opening = start.offset + bomLength;
            const lineStart = Math.max(text.lastIndexOf('\n', opening - 1), text.lastIndexOf('\r', opening - 1)) + 1;
            blocks.push({ start: lineStart, end: end.offset + bomLength, type: 'codeBlock' });
        }
        else if (type === 'label')
        {
            link.labelStart = start.offset + bomLength + 1;
            link.labelEnd = end.offset + bomLength - 1;
        }
        else if (type === 'resourceDestination')
        {
            link.start = start.offset + bomLength;
            link.end = end.offset + bomLength;
        }
        else if (type === 'link' && link.start !== undefined)
        {
            links.push(link);
        }
    }
    return { blocks, links };
}

async function protectReply(original)
{
    const { blocks, links } = await parseMarkup(original);
    const parts = [...blocks];
    for (const match of original.matchAll(annotationLine))
    {
        const start = match.index;
        if (!blocks.some((block) => start >= block.start && start < block.end))
        {
            parts.push({ type: 'annotation', start, end: start + match[0].length, firstLine: start === 0 });
        }
    }
    for (const link of links)
    {
        const label = original.slice(link.labelStart, link.labelEnd);
        const lineNumber = /\((?:line[ \t]+\d+|第[ \t]*\d+[ \t]*行)\)(?=[ \t]*$)/i.exec(label);
        let labelLocation;
        if (lineNumber)
        {
            const start = link.labelStart + lineNumber.index;
            labelLocation = { type: 'linkLineNumber', start, end: start + lineNumber[0].length };
            parts.push(labelLocation);
        }
        parts.push({ type: 'linkTarget', start: link.start, end: link.end, labelLocation });
    }
    if (parts.length === 0)
    {
        return { draft: original, parts };
    }

    parts.sort((first, second) => first.start - second.start);
    const markerPrefix = `REPLY-POLISH-${randomBytes(8).toString('hex')}-`;
    let draft = '';
    let copiedUntil = 0;
    for (const [index, part] of parts.entries())
    {
        part.marker = `${markerPrefix}${index + 1}-END`;
        part.text = original.slice(part.start, part.end);
        draft += original.slice(copiedUntil, part.start) + part.marker;
        copiedUntil = part.end;
    }
    return { draft: draft + original.slice(copiedUntil), parts, markerPrefix };
}

async function restoreReply(polished, parts, markerPrefix)
{
    const { blocks, links } = await parseMarkup(polished);
    if (blocks.length > 0 || polished.search(annotationLine) !== -1)
    {
        return { failureReason: '润色稿生成了额外的代码块或回复注释' };
    }
    const standaloneMarker = `^[ \\t]*(?<standalone>${markerPrefix}\\d+-END)[ \\t]*(?=\\r?$)`;
    const inlineMarker = `(?<inline>${markerPrefix}(?:\\d+-END)?)`;
    const markers = [...polished.matchAll(new RegExp(`${standaloneMarker}|${inlineMarker}`, 'dgm'))];
    if (markers.length !== parts.length ||
        markers.some(({ groups }, index) => (groups.standalone ?? groups.inline) !== parts[index].marker))
    {
        return { failureReason: '润色稿的占位符缺失、重复、格式错误或顺序错乱' };
    }

    const linksByTarget = new Map(links.map((link) => [link.start, link]));
    let restored = '';
    let copiedUntil = 0;
    for (const [index, part] of parts.entries())
    {
        const marker = markers[index];
        let [start, end] = marker.indices.groups.standalone ?? marker.indices.groups.inline;
        if (part.type === 'codeBlock' || part.type === 'annotation')
        {
            if (!marker.groups.standalone || (part.firstLine && marker.index !== 0))
            {
                return { failureReason: '润色稿改变了代码块或回复注释的行位置' };
            }
            [start, end] = marker.indices[0];
        }
        else if (part.type === 'linkTarget')
        {
            const link = linksByTarget.get(start);
            const label = link && polished.slice(link.labelStart, link.labelEnd).trim();
            if (!link || link.end !== end || !label ||
                (part.labelLocation && !label.endsWith(part.labelLocation.marker)))
            {
                return { failureReason: '润色稿改变了链接目标或显示文字中的行号位置' };
            }
        }
        restored += polished.slice(copiedUntil, start) + part.text;
        copiedUntil = end;
    }
    return { text: restored + polished.slice(copiedUntil) };
}

module.exports = { protectReply, restoreReply };
