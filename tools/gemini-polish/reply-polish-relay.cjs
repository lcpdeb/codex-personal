const { spawn } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const { mkdir, readdir, readFile, rename, rm, writeFile } = require('node:fs/promises');
const { EOL } = require('node:os');
const { join, resolve: resolvePath } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { WebSocket, WebSocketServer } = require('ws');
const { prepareReply, restoreReply } = require('./reply-markup.cjs');

const [appServerExecutable, relayPortArgument, desktopExecutable] = process.argv.slice(2);
const config = JSON.parse(readFileSync(0, 'utf8'));
const loopback = '127.0.0.1';
const relayPort = Number(relayPortArgument);
const configPath = join(__dirname, 'config.json');
if (typeof config.historyDirectory !== 'string' || !config.historyDirectory.trim())
{
    throw new Error('config.json: historyDirectory must be a nonempty path.');
}
const historyRoot = resolvePath(__dirname, config.historyDirectory);
const shutdown = new AbortController();
const sidebandMessages = new Set(['rawResponseItem/completed', 'rawResponse/completed']);
const codexAnnotationEnvelope = /^# Response annotations:[ \t]*\r?\nEach item contains text selected from an earlier Codex response and may include a user comment\.[^\r\n]*\r?\n<response-annotations>\r?\n([\s\S]*?)\r?\n<\/response-annotations>\r?\n(?:[ \t]*\r?\n)*## My request:[ \t]*(?=\r?$)/m;

async function readPolishHistory(threadDirectory, currentTurnFile)
{
    let files;
    try
    {
        files = await readdir(threadDirectory);
    }
    catch (error)
    {
        if (error.code === 'ENOENT')
        {
            return [];
        }
        throw error;
    }

    const records = [];
    for (const file of files.sort())
    {
        if (file !== currentTurnFile && /^[a-f0-9]{64}\.json$/.test(file))
        {
            const record = JSON.parse(await readFile(join(threadDirectory, file), 'utf8'));
            if (!Number.isFinite(record?.savedAt) || !Array.isArray(record.messages) ||
                record.messages.some((message) => typeof message?.content !== 'string' ||
                    (message.role !== 'user' && message.role !== 'assistant')))
            {
                throw new Error(`Invalid reply history record: ${file}`);
            }
            records.push(record);
        }
    }
    records.sort((first, second) => first.savedAt - second.savedAt);
    return records.flatMap((record) => record.messages);
}

async function savePolishHistory(threadDirectory, turnFile, record)
{
    await mkdir(threadDirectory, { recursive: true });
    const temporaryPath = join(threadDirectory, `${turnFile}.${randomBytes(8).toString('hex')}.tmp`);
    try
    {
        await writeFile(temporaryPath, JSON.stringify(record), { encoding: 'utf8', flag: 'wx' });
        await rename(temporaryPath, join(threadDirectory, turnFile));
    }
    catch (error)
    {
        await rm(temporaryPath, { force: true }).catch((cleanupError) =>
        {
            console.error(`[Reply polish] temporary history cleanup failed | reason=${cleanupError.code}`);
        });
        throw error;
    }
}

function failedPolish(original, failureReason)
{
    console.error(`[Reply polish] failed | timestamp=${new Date().toISOString()} | reason=${failureReason}`);
    return { text: `${original}\n\n润色失败。${failureReason}。以上为原稿。`, succeeded: false };
}

function preparePolishContextMessage(message)
{
    if (message.role !== 'user')
    {
        return message;
    }

    const content = message.content.replace(codexAnnotationEnvelope, (_, annotationsJson) =>
    {
        const parts = [];
        for (const { text, annotation } of JSON.parse(annotationsJson))
        {
            parts.push('选中的回复：\n' + text);
            if (annotation)
            {
                parts.push('评论：\n' + annotation);
            }
        }
        return parts.join('\n\n') + '\n';
    });
    return { role: message.role, content };
}

async function polishAnswer(original, context)
{
    const invalidEndpoint = '润色配置的 endpoint 必须是完整的 HTTP 或 HTTPS 地址';
    let settings;
    let endpoint;
    try
    {
        const configJson = await readFile(configPath, 'utf8');
        settings = JSON.parse(configJson.replace(/^\uFEFF/, ''))?.gemini;
        endpoint = new URL(typeof settings?.endpoint === 'string' ? settings.endpoint : '');
        if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:')
        {
            throw new Error(invalidEndpoint);
        }
        if (typeof settings.model !== 'string' || !settings.model.trim() ||
            typeof settings.apiKey !== 'string' || !settings.apiKey.trim())
        {
            throw new Error('润色配置的 model 和 apiKey 必须是非空字符串');
        }
        if (!Number.isInteger(settings.timeoutSeconds) || settings.timeoutSeconds < 1 ||
            settings.timeoutSeconds * 1000 > 0x7fff_ffff)
        {
            throw new Error('润色配置的 timeoutSeconds 必须是在转发程序计时范围内的正整数');
        }
        if (!Array.isArray(settings.instructionParagraphs) || settings.instructionParagraphs.length === 0 ||
            settings.instructionParagraphs.some((paragraph) => typeof paragraph !== 'string'))
        {
            throw new Error('润色配置的 instructionParagraphs 必须包含润色指令');
        }
    }
    catch (error)
    {
        let detail = error instanceof SyntaxError ? 'JSON 格式无效' : (error.code ?? error.message);
        if (error.code === 'ERR_INVALID_URL')
        {
            detail = invalidEndpoint;
        }
        return failedPolish(original, `读取润色配置失败（config.json：${detail}）`);
    }

    const { model, apiKey, timeoutSeconds, instructionParagraphs } = settings;
    const prepared = await prepareReply(original);
    const { draft } = prepared;
    if (draft.length === 0)
    {
        return { text: original, succeeded: true };
    }

    let requestContext;
    try
    {
        requestContext = context.map(preparePolishContextMessage);
    }
    catch
    {
        return failedPolish(original, '无法读取 Codex 的批注上下文');
    }

    const request = new AbortController();
    const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(timeoutSeconds * 1000), request.signal]);
    try
    {
        const response = await fetch(endpoint, {
            method: 'POST',
            headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify({
                model,
                stream: false,
                messages: [
                    { role: 'system', content: instructionParagraphs.join(EOL + EOL) },
                    { role: 'user', content: JSON.stringify({ context: requestContext, draft }) }
                ]
            }),
            redirect: 'manual',
            signal
        });
        if (!response.ok)
        {
            request.abort();
            return failedPolish(original, `润色网关返回 HTTP ${response.status}`);
        }

        const choice = (await response.json())?.choices?.[0];
        const polished = choice?.message?.content;
        if (typeof polished !== 'string' || !polished.trim() || choice.finish_reason === 'length')
        {
            return failedPolish(original, '润色网关未返回完整的正文');
        }

        const fencedArray = /^```json[ \t]*\r?\n(\s*\[[\s\S]*\]\s*)\r?\n```$/i.exec(polished.trim());
        const result = await restoreReply(original, prepared, JSON.parse(fencedArray?.[1] ?? polished));
        if (result.failureReason)
        {
            return failedPolish(original, result.failureReason);
        }

        console.error(`[${new Date().toISOString()}]\n--- 润色前 ---\n${original}\n--- 润色后 ---\n${result.text}`);
        return { text: result.text, succeeded: true };
    }
    catch (error)
    {
        if (signal.reason?.name === 'TimeoutError')
        {
            return failedPolish(original, `润色网关请求超时（${timeoutSeconds} 秒）`);
        }
        if (signal.aborted)
        {
            return failedPolish(original, '润色网关请求已取消');
        }
        if (error instanceof SyntaxError)
        {
            return failedPolish(original, '润色网关返回的 JSON 格式无效');
        }
        const networkCode = error.cause?.code;
        return failedPolish(original, networkCode ? `润色网关请求失败（${networkCode}）` : '润色网关请求失败');
    }
}

function send(socket, message)
{
    if (socket.readyState === WebSocket.OPEN)
    {
        socket.send(JSON.stringify(message));
    }
}

async function polishTurnAnswer({ threadId, turn }, original, userMessages)
{
    const threadDirectory = join(historyRoot, createHash('sha256').update(threadId).digest('hex'));
    const turnFile = createHash('sha256').update(turn.id).digest('hex') + '.json';
    let previousMessages;
    try
    {
        previousMessages = await readPolishHistory(threadDirectory, turnFile);
    }
    catch (error)
    {
        const detail = error.code ?? error.name;
        console.error(`[Reply polish] history read failed | threadId=${threadId} | reason=${detail}`);
        return `${original}\n\n润色记录读取失败（${detail}）。以上为原稿。`;
    }

    const result = await polishAnswer(original, [...previousMessages, ...userMessages]);
    if (!result.succeeded)
    {
        return result.text;
    }
    try
    {
        await savePolishHistory(threadDirectory, turnFile, {
            savedAt: Date.now(),
            messages: [...userMessages, { role: 'assistant', content: original }]
        });
    }
    catch (error)
    {
        const detail = error.code ?? error.name;
        console.error(`[Reply polish] history save failed | threadId=${threadId} | reason=${detail}`);
        return `${result.text}\n\n润色记录保存失败（${detail}）。`;
    }
    return result.text;
}

function connectDesktop(frontend, backendUrl, backendToken)
{
    const backend = new WebSocket(backendUrl, {
        headers: { Authorization: 'Bearer ' + backendToken },
        handshakeTimeout: 10_000
    });
    const awaitingBackend = [];
    const pendingDesktopTurnStarts = new Map();
    const desktopTurns = new Map();
    let outbound = Promise.resolve();

    function registerDesktopTurn(turnKey)
    {
        if (!desktopTurns.has(turnKey))
        {
            desktopTurns.set(turnKey, {
                userMessages: new Map(),
                finalAnswers: new Map()
            });
        }
    }

    frontend.on('message', (data) =>
    {
        const text = data.toString();
        let request;
        try
        {
            request = JSON.parse(text);
        }
        catch (error)
        {
            console.error(`[Reply relay] invalid desktop request | reason=${error.name}`);
        }

        const threadId = request?.params?.threadId;
        const input = request?.params?.input;
        const hasUserInput = typeof threadId === 'string' && Array.isArray(input) && input.length > 0;
        if (hasUserInput && request.method === 'turn/start')
        {
            pendingDesktopTurnStarts.set(request.id, threadId);
        }
        else if (hasUserInput && request.method === 'turn/steer' &&
            typeof request.params.expectedTurnId === 'string')
        {
            registerDesktopTurn(JSON.stringify([threadId, request.params.expectedTurnId]));
        }

        if (backend.readyState === WebSocket.OPEN)
        {
            backend.send(text);
        }
        else if (backend.readyState === WebSocket.CONNECTING)
        {
            awaitingBackend.push(text);
        }
    });

    backend.once('open', () =>
    {
        for (const message of awaitingBackend)
        {
            backend.send(message);
        }
        awaitingBackend.length = 0;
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

            if (method == null && pendingDesktopTurnStarts.has(message.id))
            {
                const threadId = pendingDesktopTurnStarts.get(message.id);
                pendingDesktopTurnStarts.delete(message.id);
                if (message.result?.turn)
                {
                    registerDesktopTurn(JSON.stringify([threadId, message.result.turn.id]));
                }
            }

            const isTurnBoundary = method === 'turn/started' || method === 'turn/completed';
            const turnKey = JSON.stringify([params?.threadId, isTurnBoundary ? params.turn.id : params?.turnId]);
            if (method === 'turn/started')
            {
                const request = [...pendingDesktopTurnStarts].find(([, threadId]) => threadId === params.threadId);
                if (request)
                {
                    pendingDesktopTurnStarts.delete(request[0]);
                    registerDesktopTurn(turnKey);
                }
            }

            const turnState = desktopTurns.get(turnKey);
            if (!turnState)
            {
                send(frontend, message);
                return;
            }
            const item = params?.item;
            if (method === 'item/completed' && item?.type === 'userMessage')
            {
                const content = item.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
                if (content.trim() !== '')
                {
                    turnState.userMessages.set(item.id, { role: 'user', content });
                }
            }
            else if (method === 'item/completed' && item?.type === 'agentMessage' && item.phase === 'final_answer')
            {
                turnState.finalAnswers.set(item.id, message);
                return;
            }
            else if (method === 'turn/completed')
            {
                desktopTurns.delete(turnKey);
                const { finalAnswers } = turnState;
                if (finalAnswers.size > 0)
                {
                    const completedAnswers = [...finalAnswers.values()];
                    const finalItem = completedAnswers.at(-1).params.item;
                    if (finalItem.text.trim() !== '')
                    {
                        finalItem.text = await polishTurnAnswer(params, finalItem.text, [...turnState.userMessages.values()]);
                    }
                    for (const answer of completedAnswers)
                    {
                        send(frontend, answer);
                    }
                    for (const turnItem of params.turn.items)
                    {
                        const answer = finalAnswers.get(turnItem.id);
                        if (answer)
                        {
                            turnItem.text = answer.params.item.text;
                        }
                    }
                }
            }

            send(frontend, message);
        }).catch((error) =>
        {
            console.error('[Reply relay] ' + error.message);
            frontend.close(1011, 'Reply relay failed');
        });
    });

    frontend.once('close', () =>
    {
        if (backend.readyState === WebSocket.CONNECTING)
        {
            backend.terminate();
        }
        else
        {
            backend.close();
        }
    });
    frontend.on('error', () => backend.terminate());
    backend.once('close', () =>
    {
        void outbound.finally(() => frontend.close());
    });
    backend.on('error', () => frontend.close(1011, 'App server connection failed'));
}

async function start()
{
    if (!Number.isInteger(relayPort) || relayPort < 1024 || relayPort > 65535)
    {
        throw new Error('Start the relay with start-with-polish.ps1.');
    }

    const { backendPort } = config;
    if (!Number.isInteger(backendPort) || backendPort < 1024 || backendPort > 65535 || backendPort === relayPort)
    {
        throw new Error('config.json: backendPort must be a port from 1024 to 65535 distinct from relayPort.');
    }

    const backendToken = randomBytes(32).toString('hex');
    const tokenHash = createHash('sha256').update(backendToken).digest('hex');
    const backendUrl = 'ws://' + loopback + ':' + backendPort;
    const appEnvironment = { ...process.env };
    delete appEnvironment.CODEX_GEMINI_POLISH_API_KEY;
    const backend = spawn(appServerExecutable, ['app-server', '--listen', backendUrl,
        '--ws-auth', 'capability-token', '--ws-token-sha256', tokenHash], {
        env: appEnvironment,
        stdio: ['ignore', 'ignore', 'inherit'],
        windowsHide: true
    });

    let relay;
    function stop(exitCode)
    {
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

    process.once('SIGINT', () => stop(0));
    process.once('SIGTERM', () => stop(0));
    backend.once('error', (error) =>
    {
        console.error('[App server] ' + error.message);
        stop(1);
    });
    backend.once('exit', (code) =>
    {
        if (!shutdown.signal.aborted)
        {
            console.error('[App server] exited with code ' + code);
            stop(1);
        }
    });

    try
    {
        const readyUrl = 'http://' + loopback + ':' + backendPort + '/readyz';
        let backendReady = false;
        for (let attempt = 0; attempt < 50 && !shutdown.signal.aborted; attempt++)
        {
            const response = await fetch(readyUrl, { signal: AbortSignal.timeout(500) }).catch(() => null);
            if (response?.ok)
            {
                await response.body?.cancel();
                backendReady = true;
                break;
            }
            await delay(200);
        }
        if (!backendReady)
        {
            throw new Error('Timed out waiting for the app server.');
        }

        relay = new WebSocketServer({
            host: loopback,
            port: relayPort,
            verifyClient: ({ origin }) => !origin
        });
        relay.on('connection', (frontend) => connectDesktop(frontend, backendUrl, backendToken));
        await once(relay, 'listening');
        relay.on('error', (error) =>
        {
            console.error('[Reply relay] ' + error.message);
            stop(1);
        });

        const relayUrl = 'ws://' + loopback + ':' + relayPort;
        console.log('Reply relay listening at ' + relayUrl);

        const desktopEnvironment = { ...appEnvironment, CODEX_APP_SERVER_WS_URL: relayUrl };
        delete desktopEnvironment.CODEX_APP_SERVER_FORCE_CLI;
        const desktop = spawn(desktopExecutable, [], {
            env: desktopEnvironment,
            stdio: ['ignore', 'ignore', 'pipe'],
            windowsHide: true
        });
        desktop.stderr.resume();
        desktop.once('error', (error) =>
        {
            console.error('[ChatGPT Desktop] ' + error.message);
            stop(1);
        });
        desktop.once('exit', (code) => stop(code ?? 1));
    }
    catch (error)
    {
        console.error('[Reply relay] ' + error.message);
        stop(1);
    }
}

start().catch((error) =>
{
    console.error('[Reply relay] ' + error.message);
    process.exitCode = 1;
});
