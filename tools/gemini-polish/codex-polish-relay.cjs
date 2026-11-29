const { spawn } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { createServer } = require('node:net');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { WebSocket, WebSocketServer } = require('ws');

const [codexExecutable, powershellExecutable, relayPortArgument, desktopExecutable] = process.argv.slice(2);
const loopback = '127.0.0.1';
const relayPort = Number(relayPortArgument);
const polishScript = join(__dirname, 'gemini-polish.ps1');
const polishTimeoutSeconds = 25;
const incompletePolishExitCode = 2;
const gatewayTimeoutExitCode = 3;
const activePolishProcesses = new Set();
const sidebandMessages = new Set(['rawResponseItem/completed', 'rawResponse/completed']);

function polishAnswer(original)
{
    return new Promise((resolve) =>
    {
        const process = spawn(powershellExecutable, ['-NoProfile', '-NonInteractive', '-File', polishScript], {
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true
        });
        activePolishProcesses.add(process);
        process.stdin.on('error', () => {});
        process.stdout.setEncoding('utf8');
        process.stderr.resume();

        let polished = '';
        let timedOut = false;
        let processError;
        process.stdout.on('data', (chunk) => { polished += chunk; });
        const timeout = setTimeout(() =>
        {
            timedOut = true;
            process.kill();
        }, polishTimeoutSeconds * 1000);
        process.on('error', (error) => { processError = error; });
        process.once('close', (exitCode) =>
        {
            clearTimeout(timeout);
            activePolishProcesses.delete(process);
            let failureReason;
            if (timedOut)
            {
                failureReason = `润色脚本执行超时（${polishTimeoutSeconds} 秒）`;
            }
            else if (processError)
            {
                failureReason = `无法启动或运行润色脚本（${processError.code ?? '进程错误'}）`;
            }
            else if (exitCode === gatewayTimeoutExitCode)
            {
                failureReason = 'Gemini 网关请求超时';
            }
            else if (exitCode === incompletePolishExitCode)
            {
                failureReason = 'Gemini 网关未返回完整的润色正文';
            }
            else if (exitCode === null)
            {
                failureReason = '润色脚本异常终止';
            }
            else if (exitCode !== 0)
            {
                failureReason = `润色脚本异常退出（退出码 ${exitCode}）`;
            }
            else if (polished.trim().length === 0)
            {
                failureReason = '润色脚本未返回正文';
            }

            const timestamp = new Date().toISOString();
            if (failureReason)
            {
                console.error(`[Gemini polish] failed | timestamp=${timestamp} | reason=${failureReason}`);
                resolve(`${original}\n\nGemini 润色失败。${failureReason}。以上为原稿。`);
                return;
            }

            console.error(`[${timestamp}]\n--- 润色前 ---\n${original}\n--- 润色后 ---\n${polished}`);
            resolve(polished);
        });
        process.stdin.end(JSON.stringify(original), 'utf8');
    });
}

function send(socket, message)
{
    if (socket.readyState === WebSocket.OPEN)
    {
        socket.send(JSON.stringify(message));
    }
}

function connectDesktop(frontend, backendUrl, backendToken)
{
    const backend = new WebSocket(backendUrl, {
        headers: { Authorization: 'Bearer ' + backendToken },
        handshakeTimeout: 10_000
    });
    const awaitingBackend = [];
    const answersByTurn = new Map();
    const turnByItemId = new Map();
    let outbound = Promise.resolve();

    frontend.on('message', (data) =>
    {
        if (backend.readyState === WebSocket.OPEN)
        {
            backend.send(data.toString());
        }
        else if (backend.readyState === WebSocket.CONNECTING)
        {
            awaitingBackend.push(data.toString());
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
            const item = params?.item;
            const isAnswer = item?.type === 'agentMessage' &&
                (item.phase === 'final_answer' || item.phase == null);

            if (sidebandMessages.has(method))
            {
                return;
            }

            if (method === 'item/started' && isAnswer)
            {
                turnByItemId.set(item.id, params.turnId);
                item.text = '';
            }
            else if (method === 'item/agentMessage/delta' && turnByItemId.has(params.itemId))
            {
                return;
            }
            else if (method === 'item/completed' && isAnswer)
            {
                turnByItemId.set(item.id, params.turnId);
                if (!answersByTurn.has(params.turnId))
                {
                    answersByTurn.set(params.turnId, new Map());
                }
                answersByTurn.get(params.turnId).set(item.id, message);
                return;
            }
            else if (method === 'turn/completed')
            {
                const turnId = params.turn.id;
                const answers = answersByTurn.get(turnId);
                if (answers)
                {
                    // A provider that omits the phase uses the last completed message as its final answer.
                    const lastAnswer = [...answers.values()].at(-1);
                    for (const answer of answers.values())
                    {
                        const answerItem = answer.params.item;
                        if ((answerItem.phase === 'final_answer' || answer === lastAnswer) &&
                            answerItem.text.trim() !== '')
                        {
                            answerItem.text = await polishAnswer(answerItem.text);
                        }
                        send(frontend, answer);
                    }
                    for (const turnItem of params.turn.items ?? [])
                    {
                        const answer = answers.get(turnItem.id);
                        if (answer)
                        {
                            turnItem.text = answer.params.item.text;
                        }
                    }
                    answersByTurn.delete(turnId);
                }
                for (const [itemId, itemTurnId] of turnByItemId)
                {
                    if (itemTurnId === turnId)
                    {
                        turnByItemId.delete(itemId);
                    }
                }
            }

            send(frontend, message);
        }).catch((error) =>
        {
            console.error('[Codex relay] ' + error.message);
            frontend.close(1011, 'Codex relay failed');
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
    backend.on('error', () => frontend.close(1011, 'Codex App Server connection failed'));
}

async function start()
{
    if (!codexExecutable || !powershellExecutable || !Number.isInteger(relayPort) ||
        relayPort < 1024 || relayPort > 65535)
    {
        throw new Error('Start the relay with start-codex-with-polish.ps1.');
    }

    const reservation = createServer();
    reservation.listen(0, loopback);
    await once(reservation, 'listening');
    const backendPort = reservation.address().port;
    await new Promise((resolve, reject) =>
        reservation.close((error) => error ? reject(error) : resolve()));

    const backendToken = randomBytes(32).toString('hex');
    const tokenHash = createHash('sha256').update(backendToken).digest('hex');
    const backendUrl = 'ws://' + loopback + ':' + backendPort;
    const appEnvironment = { ...process.env };
    delete appEnvironment.CODEX_GEMINI_POLISH_API_KEY;
    delete appEnvironment.CODEX_GEMINI_POLISH_MODEL;
    const backend = spawn(codexExecutable, ['app-server', '--listen', backendUrl,
        '--ws-auth', 'capability-token', '--ws-token-sha256', tokenHash], {
        env: appEnvironment,
        stdio: ['ignore', 'ignore', 'inherit'],
        windowsHide: true
    });

    let relay;
    let stopping = false;
    function stop(exitCode)
    {
        if (stopping)
        {
            return;
        }
        stopping = true;
        process.exitCode = exitCode;
        for (const client of relay?.clients ?? [])
        {
            client.terminate();
        }
        relay?.close();
        for (const runningPolishProcess of activePolishProcesses)
        {
            runningPolishProcess.kill();
        }
        if (backend.exitCode == null)
        {
            backend.kill();
        }
    }

    process.once('SIGINT', () => stop(0));
    process.once('SIGTERM', () => stop(0));
    backend.once('error', (error) =>
    {
        console.error('[Codex App Server] ' + error.message);
        stop(1);
    });
    backend.once('exit', (code) =>
    {
        if (!stopping)
        {
            console.error('[Codex App Server] exited with code ' + code);
            stop(1);
        }
    });

    try
    {
        const readyUrl = 'http://' + loopback + ':' + backendPort + '/readyz';
        let backendReady = false;
        for (let attempt = 0; attempt < 50 && !stopping; attempt++)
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
            throw new Error('Timed out waiting for Codex App Server.');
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
            console.error('[Codex relay] ' + error.message);
            stop(1);
        });

        const relayUrl = 'ws://' + loopback + ':' + relayPort;
        console.log('Codex relay listening at ' + relayUrl);

        if (desktopExecutable)
        {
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
    }
    catch (error)
    {
        console.error('[Codex relay] ' + error.message);
        stop(1);
    }
}

start().catch((error) =>
{
    console.error('[Codex relay] ' + error.message);
    process.exitCode = 1;
});
