const { spawn } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const { join, resolve: resolvePath } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { WebSocket, WebSocketServer } = require('ws');
const { polishReply } = require('./reply-polish.cjs');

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

if (!hasText(config.historyDirectory))
{
    throw new Error('config.json: historyDirectory must be a nonempty path.');
}
const historyRoot = resolvePath(__dirname, config.historyDirectory);

function connectDesktop(frontend, backendUrl, backendToken)
{
    const backend = new WebSocket(backendUrl, {
        headers: { Authorization: 'Bearer ' + backendToken },
        handshakeTimeout: 10_000
    });
    const waiting = [];
    const turns = new Map();
    const outboundByThread = new Map();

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

    function failConnection(error)
    {
        console.error('[Reply relay] ' + error.message);
        frontend.close(1011, 'Reply relay failed');
    }

    backend.on('message', (data) =>
    {
        try
        {
            const message = JSON.parse(data.toString());
            if (sidebandMessages.has(message.method))
            {
                return;
            }
            const threadId = message.params?.threadId;
            if (threadId === undefined)
            {
                send(message);
                return;
            }

            const previous = outboundByThread.get(threadId) ?? Promise.resolve();
            const task = previous.then(() => handleThreadMessage(message)).catch(failConnection).finally(() =>
            {
                if (outboundByThread.get(threadId) === task)
                {
                    outboundByThread.delete(threadId);
                }
            });
            outboundByThread.set(threadId, task);
        }
        catch (error)
        {
            failConnection(error);
        }
    });

    async function handleThreadMessage(message)
    {
        const { method, params } = message;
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
                    finalItem.text = await polishReply({
                        threadId: params.threadId,
                        turnId: params.turn.id,
                        original: displayedItem.text,
                        userMessages: [...state.userMessages.values()],
                        configPath,
                        historyRoot,
                        shutdownSignal: shutdown.signal,
                        updateReply(text)
                        {
                            if (text !== displayedItem.text)
                            {
                                displayedItem.text = text;
                                send(update);
                            }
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
    }

    frontend.once('close', () => backend.close());
    frontend.on('error', () => backend.terminate());
    backend.once('close', () =>
    {
        void Promise.allSettled([...outboundByThread.values()]).then(() => frontend.close());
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
