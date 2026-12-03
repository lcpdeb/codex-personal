const { setTimeout: delay } = require('node:timers/promises');
const { displaySections, parseMarkup, markupStructure, escapeMarkdownText } = require('./reply-markup.cjs');

function* characterSteps(oldChars, newChars) {
    // Preserve matching characters throughout the text, including between separate edits.
    const shared = Array.from({ length: oldChars.length + 1 }, () => new Uint32Array(newChars.length + 1));
    for (let oldIndex = oldChars.length - 1; oldIndex >= 0; oldIndex--) {
        for (let newIndex = newChars.length - 1; newIndex >= 0; newIndex--) {
            if (oldChars[oldIndex] === newChars[newIndex]) {
                shared[oldIndex][newIndex] = 1 + shared[oldIndex + 1][newIndex + 1];
            }
            else {
                shared[oldIndex][newIndex] = Math.max(shared[oldIndex + 1][newIndex], shared[oldIndex][newIndex + 1]);
            }
        }
    }

    let oldIndex = 0;
    let newIndex = 0;
    while (oldIndex < oldChars.length || newIndex < newChars.length) {
        if (oldChars[oldIndex] === newChars[newIndex]) {
            oldIndex++;
            newIndex++;
            continue;
        }
        const oldStart = oldIndex;
        const newStart = newIndex;
        while ((oldIndex < oldChars.length || newIndex < newChars.length) && oldChars[oldIndex] !== newChars[newIndex]) {
            if (newIndex === newChars.length || (oldIndex < oldChars.length && shared[oldIndex + 1][newIndex] >= shared[oldIndex][newIndex + 1])) {
                oldIndex++;
            }
            else {
                newIndex++;
            }
        }
        const oldLength = oldIndex - oldStart;
        const newLength = newIndex - newStart;
        for (let step = 1; step <= Math.max(oldLength, newLength); step++) {
            const oldEnd = oldStart + Math.min(step, oldLength);
            const newEnd = newStart + Math.min(step, newLength);
            yield newChars.slice(0, newEnd).concat(oldChars.slice(oldEnd));
        }
    }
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

function createReplyAnimation(original, blockRanges, updateReply, shouldStop, characterDelayMs) {
    const blocks = blockRanges.map(({ end }, index) => {
        const start = blockRanges[index - 1]?.end ?? 0;
        const text = original.slice(start, end);
        return { original: text, displayedText: text };
    });
    const tail = original.slice(blockRanges.at(-1)?.end ?? 0);
    return { replace, restore, finish };

    function replace(number, text, onFailure) {
        const block = blocks[number - 1];
        block.task = play(block, text).catch((error) => {
            onFailure(error);
            restore(number);
        });
    }

    function restore(number) {
        const block = blocks[number - 1];
        block.cancelled = true;
        block.displayedText = block.original;
        updateReply(assemble());
    }

    async function play(block, text) {
        const stopped = () => shouldStop() || block.cancelled;
        for await (const frame of displayFrames(block.original, text, stopped)) {
            if (stopped()) {
                return;
            }
            if (frame !== block.displayedText) {
                block.displayedText = frame;
                updateReply(assemble());
                await delay(characterDelayMs);
            }
        }
        if (!stopped()) {
            block.displayedText = text;
            updateReply(assemble());
        }
    }

    function assemble() {
        return blocks.map((block) => block.displayedText).join('') + tail;
    }

    async function finish() {
        await Promise.all(blocks.map((block) => block.task));
        return assemble();
    }
}

module.exports = { createReplyAnimation };
