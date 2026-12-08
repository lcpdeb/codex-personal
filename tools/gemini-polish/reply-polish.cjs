const { createHash, randomBytes } = require('node:crypto');
const { mkdir, readdir, readFile, rename, rm, writeFile } = require('node:fs/promises');
const { EOL } = require('node:os');
const { join } = require('node:path');
const { prepareReply, restoreBlock } = require('./reply-markup.cjs');
const { formatReplyForDisplay } = require('./reply-display-format.cjs');
const { createReplyAnimation } = require('./reply-animation.cjs');

const hasText = (value) => typeof value === 'string' && value.trim() !== '';
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const codexAnnotationEnvelope = /^# Response annotations:[ \t]*\r?\nEach item contains text selected from an earlier Codex response and may include a user comment\.[^\r\n]*\r?\n<response-annotations>\r?\n([\s\S]*?)\r?\n<\/response-annotations>\r?\n(?:[ \t]*\r?\n)*## My request:[ \t]*(?=\r?$)/m;

async function readPolishHistory(directory, currentTurnFile)
{
    const files = await readdir(directory).catch((error) =>
    {
        if (error.code === 'ENOENT')
        {
            return [];
        }
        throw error;
    });

    const records = [];
    for (const file of files.sort())
    {
        if (file === currentTurnFile || !/^[a-f0-9]{64}\.json$/.test(file))
        {
            continue;
        }
        const record = JSON.parse(await readFile(join(directory, file), 'utf8'));
        if (!Number.isFinite(record?.savedAt)
            || !Array.isArray(record.messages)
            || record.messages.some((message) => typeof message?.content !== 'string'
                || (message.role !== 'user' && message.role !== 'assistant')))
        {
            throw new Error(`Invalid reply history record: ${file}`);
        }
        records.push(record);
    }
    return records.sort((first, second) => first.savedAt - second.savedAt).flatMap((record) => record.messages);
}

async function savePolishHistory(directory, turnFile, record)
{
    await mkdir(directory, { recursive: true });
    const temporaryPath = join(directory, `${turnFile}.${randomBytes(8).toString('hex')}.tmp`);
    try
    {
        await writeFile(temporaryPath, JSON.stringify(record), { encoding: 'utf8', flag: 'wx' });
        await rename(temporaryPath, join(directory, turnFile));
    }
    catch (error)
    {
        await rm(temporaryPath, { force: true }).catch((cleanupError) =>
            console.error(`[Reply polish] temporary history cleanup failed | reason=${cleanupError.code}`));
        throw error;
    }
}

function preparePolishContextMessage(message)
{
    if (message.role !== 'user')
    {
        return message;
    }

    const content = message.content.replace(codexAnnotationEnvelope, (_, json) =>
        [...JSON.parse(json)].map(({ text, annotation }) =>
            '选中的回复：\n' + text + (annotation ? '\n\n评论：\n' + annotation : '')
        ).join('\n\n') + '\n');
    return { role: message.role, content };
}

async function* readChatCompletionEvents(body)
{
    let pending = '';
    for await (const chunk of body.pipeThrough(new TextDecoderStream()))
    {
        const events = (pending + chunk).split(/\r?\n\r?\n/);
        pending = events.pop();
        for (const event of events)
        {
            const lines = event.split(/\r?\n/);
            const data = lines.filter((line) => line.startsWith('data:'))
                .map((line) => line.slice(5).replace(/^ /, '')).join('\n');
            if (data)
            {
                yield { data, failed: lines.some((line) => /^event: ?error$/.test(line)) };
            }
        }
    }
}

async function polishReply({ threadId, turnId, original, userMessages, updateReply, configPath, historyRoot, shutdownSignal })
{
    let rawModelOutput = '';
    const directory = join(historyRoot, sha256(threadId));
    const turnFile = sha256(turnId) + '.json';
    const historyFailure = (action, error) =>
    {
        const detail = error.code ?? error.name;
        const label = action === 'read' ? '读取' : '保存';
        console.error(`[Reply polish] history ${action} failed | threadId=${threadId} | reason=${detail}`);
        return `润色记录${label}失败（${detail}）。`;
    };
    let previousMessages;
    try
    {
        previousMessages = await readPolishHistory(directory, turnFile);
    }
    catch (error)
    {
        const notice = historyFailure('read', error);
        return finishReply(`${original}\n\n${notice}以上为原稿。`, notice);
    }

    const fail = (reason) => finishReply(originalWithFailure(reason), reason);
    const invalidEndpoint = '润色配置的 endpoint 必须是完整的 HTTP 或 HTTPS 地址';
    const configFailure = (detail) => fail(`读取润色配置失败（config.json：${detail}）`);
    let settings;
    let endpoint;
    try
    {
        settings = JSON.parse((await readFile(configPath, 'utf8')).replace(/^\uFEFF/, ''))?.gemini;
        endpoint = new URL(typeof settings?.endpoint === 'string' ? settings.endpoint : '');
    }
    catch (error)
    {
        if (error.code === 'ERR_INVALID_URL')
        {
            return configFailure(invalidEndpoint);
        }
        return configFailure(error instanceof SyntaxError ? 'JSON 格式无效' : (error.code ?? error.message));
    }
    if (!/^https?:$/.test(endpoint.protocol))
    {
        return configFailure(invalidEndpoint);
    }

    const { model, apiKey, reasoningEffort, timeoutSeconds, characterDelayMs, instructionParagraphs } = settings;
    if (!hasText(model) || !hasText(apiKey))
    {
        return configFailure('润色配置的 model 和 apiKey 必须是非空字符串');
    }
    if (reasoningEffort !== undefined && !hasText(reasoningEffort))
    {
        return configFailure('润色配置的 reasoningEffort 必须是非空字符串');
    }
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds * 1000 > 0x7fff_ffff)
    {
        return configFailure('润色配置的 timeoutSeconds 必须是在转发程序计时范围内的正整数');
    }
    if (!Number.isInteger(characterDelayMs) || characterDelayMs < 1 || characterDelayMs > 0x7fff_ffff)
    {
        return configFailure('润色配置的 characterDelayMs 必须是在转发程序计时范围内的正整数（单位为毫秒）');
    }
    if (!Array.isArray(instructionParagraphs)
        || instructionParagraphs.length === 0
        || instructionParagraphs.some((paragraph) => typeof paragraph !== 'string'))
    {
        return configFailure('润色配置的 instructionParagraphs 必须包含润色指令');
    }

    const prepared = await prepareReply(original);
    let polishResult = { text: original };
    if (prepared.draft.length > 0)
    {
        let context;
        try
        {
            context = [...previousMessages, ...userMessages].map(preparePolishContextMessage);
        }
        catch
        {
            return fail('无法读取 Codex 的批注上下文');
        }

        const request = new AbortController();
        const signal = AbortSignal.any([shutdownSignal, AbortSignal.timeout(timeoutSeconds * 1000), request.signal]);
        const { addFragment, finish, stop } = createReplyProgress(original, prepared, updateReply, shutdownSignal, characterDelayMs);
        let hasPolishText = false;
        let lineNumber = 0;
        const lineFailures = [];
        try
        {
            const response = await fetch(endpoint, {
                method: 'POST',
                redirect: 'manual',
                signal,
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    'Content-Type': 'application/json; charset=utf-8',
                    'session-id': `polish-${threadId}`
                },
                body: JSON.stringify({
                    model,
                    reasoning_effort: reasoningEffort,
                    stream: true,
                    messages: [
                        { role: 'system', content: instructionParagraphs.join(EOL + EOL) },
                        { role: 'user', content: JSON.stringify({ context, draft: prepared.draft }) }
                    ]
                })
            });
            if (!response.ok)
            {
                request.abort();
                return fail(`润色网关返回 HTTP ${response.status}`);
            }

            let pendingLine = '';
            let finishReason;
            let streamComplete = false;
            polishResult = { failureReason: '润色网关未返回完整的正文' };
            for await (const { data, failed } of readChatCompletionEvents(response.body))
            {
                if (data.trim() === '[DONE]')
                {
                    streamComplete = finishReason === 'stop' && hasPolishText;
                    break;
                }
                const chunk = JSON.parse(data);
                if (failed || chunk.error)
                {
                    if (chunk.error?.code !== 'incomplete_stream')
                    {
                        polishResult = { failureReason: '润色网关的流式输出中断' };
                    }
                    break;
                }
                const choice = chunk.choices?.[0];
                finishReason = choice?.finish_reason ?? finishReason;
                const content = choice?.delta?.content;
                if (typeof content === 'string' && content.length > 0)
                {
                    rawModelOutput += content;
                    hasPolishText ||= hasText(content);
                    const lines = (pendingLine + content).split('\n');
                    pendingLine = lines.pop();
                    for (const line of lines)
                    {
                        addLine(line);
                    }
                }
            }
            if (streamComplete)
            {
                if (pendingLine)
                {
                    addLine(pendingLine);
                }
                polishResult = await finish();
                polishResult.failures.push(...lineFailures);
            }
        }
        catch (error)
        {
            let failureReason;
            if (signal.aborted)
            {
                failureReason = signal.reason.name === 'TimeoutError'
                    ? `润色网关请求超时（${timeoutSeconds} 秒）`
                    : '润色网关请求已取消';
            }
            else if (error instanceof SyntaxError)
            {
                failureReason = '润色网关返回的 JSON 格式无效';
            }
            else
            {
                const networkCode = error.cause?.code;
                failureReason = networkCode ? `润色网关请求失败（${networkCode}）` : '润色网关请求失败';
            }
            if (!hasPolishText)
            {
                return fail(failureReason);
            }
            polishResult = { failureReason };
        }
        finally
        {
            stop();
        }

        function addLine(line)
        {
            lineNumber++;
            let fragment;
            try
            {
                fragment = JSON.parse(line);
            }
            catch
            {
                lineFailures.push(`Gemini 返回第 ${lineNumber} 行：JSON 格式无效`);
                return;
            }
            const failureReason = addFragment(fragment);
            if (failureReason)
            {
                lineFailures.push(`Gemini 返回第 ${lineNumber} 行：${failureReason}`);
            }
        }
    }

    let historyNotice = '';
    try
    {
        await savePolishHistory(directory, turnFile, {
            savedAt: Date.now(),
            messages: [...userMessages, { role: 'assistant', content: original }]
        });
    }
    catch (error)
    {
        historyNotice = `\n\n${historyFailure('save', error)}`;
    }
    let replyText = polishResult.text;
    if (polishResult.failureReason)
    {
        replyText = originalWithFailure(polishResult.failureReason);
    }
    else if (polishResult.failures?.length)
    {
        const failureItems = polishResult.failures.map((failureReason) => '- ' + failureReason + '。');
        replyText = replyText.replace(/[\r\n]+$/, '') + '\n\n润色失败：\n' + failureItems.join('\n');
    }
    replyText += historyNotice;
    if (prepared.draft.length > 0 || historyNotice)
    {
        const failureReason = polishResult.failureReason || polishResult.failures?.join('，') || historyNotice.trim();
        return finishReply(replyText, failureReason);
    }
    return replyText;

    function originalWithFailure(reason)
    {
        return `${original}\n\n润色失败。${reason}。以上为原稿。`;
    }

    function finishReply(replyText, failureReason)
    {
        const timestamp = new Date().toISOString();
        let heading;
        if (failureReason)
        {
            heading = `[Reply polish] failed | timestamp=${timestamp} | reason=${failureReason}`;
        }
        else
        {
            heading = `[${timestamp}]`;
        }
        const lines = [heading,
            '------------------------------ 润色前 ------------------------------', original];
        if (rawModelOutput)
        {
            lines.push('------------------------------ 模型原始返回 ------------------------------', rawModelOutput);
        }
        lines.push('------------------------------ 润色后 ------------------------------', replyText);
        if (!/[\r\n]$/.test(replyText))
        {
            lines.push('');
        }
        console.error(lines.join('\n'));
        return replyText;
    }
}

function createReplyProgress(original, { parts, blockRanges }, updateReply, shutdownSignal, characterDelayMs) {
    const fragments = new Map();
    const textById = new Map();
    const blocks = blockRanges.map(({ end, partEnd }, index) => {
        const start = blockRanges[index - 1]?.end ?? 0;
        const blockParts = parts.slice(blockRanges[index - 1]?.partEnd ?? 0, partEnd);
        const block = { number: index + 1, start, end, parts: blockParts, pending: 0 };
        for (const { id, canReflow } of blockParts) {
            if (id !== undefined) {
                fragments.set(id, { block, canReflow });
                block.pending++;
            }
        }
        return block;
    });
    let stopped = false;
    const shouldStop = () => stopped || shutdownSignal.aborted;
    const animation = createReplyAnimation(original, blockRanges, updateReply, shouldStop, characterDelayMs);
    return { addFragment, finish, stop };

    function failBlock(block, reason) {
        block.failureReason ??= reason;
        animation.restore(block.number);
    }

    function addFragment(fragment) {
        const entry = fragments.get(fragment?.id);
        if (!entry) {
            return '片段编号无效';
        }
        const { id, text } = fragment;
        const { block, canReflow } = entry;
        if (textById.has(id)) {
            failBlock(block, '润色片段编号重复');
        }
        else {
            let normalizedText;
            block.pending--;
            if (typeof text !== 'string') {
                failBlock(block, '润色片段正文必须是字符串');
            }
            else {
                const trimmed = text.replace(/\r\n?|[\u2028\u2029]/g, '\n').trim();
                normalizedText = canReflow ? trimmed : trimmed.replace(/[ \t]*\n[ \t\n]*/g, ' ');
            }
            textById.set(id, normalizedText);
        }
        if (!block.pending && !block.failureReason && !block.preparation) {
            block.preparation = prepareBlock(block);
        }
    }

    async function prepareBlock(block) {
        if (shouldStop() || block.failureReason) {
            return;
        }
        let stage = '回填';
        try {
            const restored = restoreBlock(original, block, textById);
            if (restored.failureReason) {
                failBlock(block, restored.failureReason);
                return;
            }
            stage = '排版';
            const text = await formatReplyForDisplay(restored.text);
            if (!shouldStop() && !block.failureReason) {
                stage = '逐字显示';
                animation.replace(block.number, text, (error) => {
                    block.failureReason ??= '逐字显示失败：' + error.message;
                });
            }
        }
        catch (error) {
            failBlock(block, stage + '失败：' + error.message);
        }
    }

    function stop() {
        stopped = true;
    }

    async function finish() {
        for (const block of blocks) {
            if (block.pending) {
                failBlock(block, '缺少 ' + block.pending + ' 个润色片段');
            }
        }
        await Promise.all(blocks.map((block) => block.preparation));
        const text = await animation.finish();
        const failures = blocks.filter((block) => block.failureReason)
            .map((block) => '第 ' + block.number + ' 段：' + block.failureReason);
        return { text, failures };
    }
}

module.exports = { polishReply };
