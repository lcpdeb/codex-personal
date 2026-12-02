const { spawn } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const { mkdir, readdir, readFile, rename, rm, writeFile } = require('node:fs/promises');
const { EOL } = require('node:os');
const { join, resolve: resolvePath } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { WebSocket, WebSocketServer } = require('ws');
const { prepareReply, createReplyRestorer } = require('./reply-markup.cjs');

const [appServerExecutable, relayPortArgument, desktopExecutable] = process.argv.slice(2);
const config = JSON.parse(readFileSync(0, 'utf8'));
const configPath = join(__dirname, 'config.json');
const loopback = '127.0.0.1';
const relayPort = Number(relayPortArgument);
const shutdown = new AbortController();
const hasText = (value) => typeof value === 'string' && value.trim() !== '';
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const isPort = (value) => Number.isInteger(value) && value >= 1024 && value <= 65535;
const turnKey = (threadId, turnId) => JSON.stringify([threadId, turnId]);
const sidebandMessages = new Set(['rawResponseItem/completed', 'rawResponse/completed']);
const codexAnnotationEnvelope = /^# Response annotations:[ \t]*\r?\nEach item contains text selected from an earlier Codex response and may include a user comment\.[^\r\n]*\r?\n<response-annotations>\r?\n([\s\S]*?)\r?\n<\/response-annotations>\r?\n(?:[ \t]*\r?\n)*## My request:[ \t]*(?=\r?$)/m;

if (!hasText(config.historyDirectory))
{
    throw new Error('config.json: historyDirectory must be a nonempty path.');
}
const historyRoot = resolvePath(__dirname, config.historyDirectory);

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

async function polishTurnAnswer({ threadId, turn }, original, userMessages, updateReply)
{
    const directory = join(historyRoot, sha256(threadId));
    const turnFile = sha256(turn.id) + '.json';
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
        return `${original}\n\n${historyFailure('read', error)}以上为原稿。`;
    }

    const fail = (reason) =>
    {
        logPolishResult(reason);
        return originalWithFailure(reason);
    };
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
        const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(timeoutSeconds * 1000), request.signal]);
        const { addFragment, finish, stop } = createReplyRestorer(original, prepared, updateReply, shutdown.signal, characterDelayMs);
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
    if (prepared.draft.length > 0)
    {
        logPolishResult(polishResult.failureReason ?? polishResult.failures?.join('，'), replyText);
    }
    return replyText;

    function originalWithFailure(reason)
    {
        return `${original}\n\n润色失败。${reason}。以上为原稿。`;
    }

    function logPolishResult(failureReason, replyText)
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
        const lines = [heading];
        if (hasText(replyText))
        {
            lines.push('------------------------------ 润色前 ------------------------------', original,
                '------------------------------ 润色后 ------------------------------', replyText);
            if (!/[\r\n]$/.test(replyText))
            {
                lines.push('');
            }
        }
        console.error(lines.join('\n'));
    }
}

function connectDesktop(frontend, backendUrl, backendToken)
{
    const backend = new WebSocket(backendUrl, {
        headers: { Authorization: 'Bearer ' + backendToken },
        handshakeTimeout: 10_000
    });
    const waiting = [];
    const turns = new Map();
    let outbound = Promise.resolve();

    function send(message)
    {
        if (frontend.readyState === WebSocket.OPEN)
        {
            frontend.send(JSON.stringify(message));
        }
    }

    frontend.on('message', (data) =>
    {
        const text = data.toString();
        if (backend.readyState === WebSocket.OPEN)
        {
            backend.send(text);
        }
        else if (backend.readyState === WebSocket.CONNECTING)
        {
            waiting.push(text);
        }
    });

    backend.once('open', () =>
    {
        for (const text of waiting)
        {
            backend.send(text);
        }
        waiting.length = 0;
    });

    backend.on('message', (data) =>
    {
        outbound = outbound.then(async () =>
        {
            const message = JSON.parse(data.toString());
            const { method, params } = message;
            if (sidebandMessages.has(method))
            {
                return;
            }

            if (method === 'item/started' && params?.item?.type === 'agentMessage')
            {
                const state = turns.get(turnKey(params.threadId, params.turnId));
                state?.startedAtByItem.set(params.item.id, params.startedAtMs);
            }
            else if (method === 'item/completed')
            {
                const { threadId, turnId, item } = params ?? {};
                const key = turnKey(threadId, turnId);
                let state = turns.get(key);
                if (item?.type === 'userMessage')
                {
                    if (!state)
                    {
                        state = { userMessages: new Map(), finalAnswers: new Map(), startedAtByItem: new Map() };
                        turns.set(key, state);
                    }
                    const content = item.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
                    if (content.trim() !== '')
                    {
                        state.userMessages.set(item.id, { role: 'user', content });
                    }
                }
                else if (state && item?.type === 'agentMessage' && item.phase === 'final_answer')
                {
                    state.finalAnswers.set(item.id, message);
                    return;
                }
            }
            else if (method === 'turn/completed')
            {
                const key = turnKey(params.threadId, params.turn.id);
                const state = turns.get(key);
                turns.delete(key);
                if (state?.finalAnswers.size > 0)
                {
                    const answers = [...state.finalAnswers.values()];
                    const finalItem = answers.at(-1).params.item;
                    if (finalItem.text.trim() !== '')
                    {
                        const displayedItem = { ...finalItem };
                        const update = {
                            method: 'item/started',
                            params: {
                                threadId: params.threadId, turnId: params.turn.id, item: displayedItem,
                                startedAtMs: state.startedAtByItem.get(displayedItem.id) ?? Date.now()
                            }
                        };
                        finalItem.text = await polishTurnAnswer(params, displayedItem.text, [...state.userMessages.values()], (text) =>
                        {
                            if (text !== displayedItem.text)
                            {
                                displayedItem.text = text;
                                send(update);
                            }
                        });
                    }
                    for (const answer of answers)
                    {
                        send(answer);
                    }
                    for (const item of params.turn.items)
                    {
                        const answer = state.finalAnswers.get(item.id);
                        if (answer)
                        {
                            item.text = answer.params.item.text;
                        }
                    }
                }
            }
            send(message);
        }).catch((error) =>
        {
            console.error('[Reply relay] ' + error.message);
            frontend.close(1011, 'Reply relay failed');
        });
    });

    frontend.once('close', () => backend.close());
    frontend.on('error', () => backend.terminate());
    backend.once('close', () =>
    {
        void outbound.finally(() => frontend.close());
    });
    backend.on('error', () => frontend.close(1011, 'App server connection failed'));
}

function launch(executable, args, env, stderr)
{
    return spawn(executable, args, {
        env,
        stdio: ['ignore', 'ignore', stderr],
        windowsHide: true
    });
}

async function waitForBackend(port)
{
    const url = `http://${loopback}:${port}/readyz`;
    for (let attempt = 0; attempt < 50 && !shutdown.signal.aborted; attempt++)
    {
        const response = await fetch(url, { signal: AbortSignal.timeout(500) }).catch(() => null);
        if (response?.ok)
        {
            return response.body?.cancel();
        }
        await delay(200);
    }
    throw new Error('Timed out waiting for the app server.');
}

async function start()
{
    if (!isPort(relayPort))
    {
        throw new Error('Start the relay with start-with-polish.ps1.');
    }
    const { backendPort } = config;
    if (!isPort(backendPort) || backendPort === relayPort)
    {
        throw new Error('config.json: backendPort must be a port from 1024 to 65535 distinct from relayPort.');
    }

    const backendToken = randomBytes(32).toString('hex');
    const backendUrl = `ws://${loopback}:${backendPort}`;
    const appEnvironment = { ...process.env };
    delete appEnvironment.CODEX_GEMINI_POLISH_API_KEY;
    const backend = launch(appServerExecutable, ['app-server', '--listen', backendUrl,
        '--ws-auth', 'capability-token', '--ws-token-sha256', sha256(backendToken)], appEnvironment, 'inherit');
    let relay;

    function stop(exitCode, message)
    {
        if (message)
        {
            console.error(message);
        }
        if (shutdown.signal.aborted)
        {
            return;
        }
        shutdown.abort();
        process.exitCode = exitCode;
        for (const client of relay?.clients ?? [])
        {
            client.terminate();
        }
        relay?.close();
        if (backend.exitCode == null)
        {
            backend.kill();
        }
    }

    for (const signal of ['SIGINT', 'SIGTERM'])
    {
        process.once(signal, () => stop(0));
    }
    backend.once('error', (error) => stop(1, '[App server] ' + error.message));
    backend.once('exit', (code) =>
    {
        if (!shutdown.signal.aborted)
        {
            stop(1, '[App server] exited with code ' + code);
        }
    });

    try
    {
        await waitForBackend(backendPort);
        relay = new WebSocketServer({
            host: loopback,
            port: relayPort,
            verifyClient: ({ origin }) => !origin
        });
        relay.on('connection', (frontend) => connectDesktop(frontend, backendUrl, backendToken));
        await once(relay, 'listening');
        relay.on('error', (error) => stop(1, '[Reply relay] ' + error.message));

        const relayUrl = `ws://${loopback}:${relayPort}`;
        console.log('Reply relay listening at ' + relayUrl);
        const desktopEnvironment = { ...appEnvironment, CODEX_APP_SERVER_WS_URL: relayUrl };
        delete desktopEnvironment.CODEX_APP_SERVER_FORCE_CLI;
        const desktop = launch(desktopExecutable, [], desktopEnvironment, 'ignore');
        desktop.once('error', (error) => stop(1, '[ChatGPT Desktop] ' + error.message));
        desktop.once('exit', (code) => stop(code ?? 1));
    }
    catch (error)
    {
        stop(1, '[Reply relay] ' + error.message);
    }
}

start().catch((error) =>
{
    console.error('[Reply relay] ' + error.message);
    process.exitCode = 1;
});
