import { readFileSync, realpathSync, statSync } from 'node:fs';
import { request } from 'node:http';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const CLOSED_LINE = "Onlook isn't open. Open Onlook, then try again.";
export const CLOSED_INSTRUCTIONS = "Onlook isn't open, so its tools aren't here yet. Ask the person to open Onlook. Its tools appear once it is open, and get_onlook_guide then explains how to use them.";
export const TIMEOUT_LINE = "Onlook didn't answer in time, but it may still have done this: check with list_frames or capture_frame before you try again.";
export const BATCH_LINE = "Onlook's bridge takes one message at a time. Send them separately.";
export const POLL_MS = 3000;
export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07'];
export const REQUEST_TIMEOUT_MS = 30_000;
export const TOOL_TIMEOUT_MS = 55_000;
export const CHECK_TIMEOUT_MS = 10_000;

const DOWN = 'down';
const TIMED_OUT = 'timed-out';
const CONNECTED = 'connected';
const NO_SESSION = 'no-session';
const FORGOTTEN = 'forgotten';

function readConnection(connectionFile) {
  try {
    const mtimeMs = statSync(connectionFile).mtimeMs;
    const parsed = JSON.parse(readFileSync(connectionFile, 'utf8'));
    const url = typeof parsed.tokenUrl === 'string' ? new URL(parsed.tokenUrl) : undefined;
    if (url === undefined || url.protocol !== 'http:') return { mtimeMs };
    return { url, mtimeMs, pid: parsed.pid };
  } catch {
    return undefined;
  }
}

function sameUserProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function post(url, message, sessionId, timeoutMs, active) {
  const body = JSON.stringify(message);
  return new Promise((resolve) => {
    let timedOut = false;
    const req = request(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'content-length': Buffer.byteLength(body),
        ...(sessionId === undefined ? {} : { 'mcp-session-id': sessionId }),
        'onlook-reinitializes': '1',
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', () => resolve(timedOut ? TIMED_OUT : DOWN));
      res.on('end', () => {
        clearTimeout(timer);
        if (res.statusCode === 404) {
          resolve(sessionId === undefined ? DOWN : FORGOTTEN);
          return;
        }
        const session = res.headers['mcp-session-id'];
        resolve({
          status: res.statusCode ?? 0,
          sessionId: typeof session === 'string' ? session : undefined,
          contentType: String(res.headers['content-type'] ?? ''),
          text: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    const timer = setTimeout(() => {
      timedOut = true;
      req.destroy();
    }, timeoutMs);
    active.add(req);
    req.on('close', () => {
      clearTimeout(timer);
      active.delete(req);
    });
    req.on('error', () => resolve(timedOut ? TIMED_OUT : DOWN));
    req.end(body);
  });
}

function endSession(url, sessionId, timeoutMs) {
  return new Promise((resolve) => {
    const req = request(url, { method: 'DELETE', headers: { 'mcp-session-id': sessionId } }, (res) => {
      res.resume();
      res.on('end', resolve);
      res.on('error', resolve);
    });
    req.setTimeout(timeoutMs, () => req.destroy());
    req.on('error', resolve);
    req.on('close', resolve);
    req.end();
  });
}

function within(promise, ms) {
  let timer;
  const expiry = new Promise((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
  });
  return Promise.race([promise, expiry]).finally(() => clearTimeout(timer));
}

function messagesIn(reply) {
  try {
    if (reply.text.trim() === '') return [];
    if (reply.contentType.includes('text/event-stream')) {
      return reply.text.split('\n').filter((line) => line.startsWith('data:')).map((line) => JSON.parse(line.slice('data:'.length)));
    }
    return [JSON.parse(reply.text)];
  } catch {
    return [];
  }
}

export function runBridge(options) {
  const { input, output, connectionFile } = options;
  const pollMs = options.pollMs ?? POLL_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const toolTimeoutMs = options.toolTimeoutMs ?? TOOL_TIMEOUT_MS;
  const checkTimeoutMs = options.checkTimeoutMs ?? CHECK_TIMEOUT_MS;
  const active = new Set();
  let initialize;
  let sessionId;
  let live = false;
  let poll;
  let connecting;
  let sessionless = false;
  let failedAt = -1;
  let closed = false;
  let bridgeIds = 0;

  const send = (message) => {
    if (!closed) output.write(`${JSON.stringify(message)}\n`);
  };
  const fail = (id, text) => send({ jsonrpc: '2.0', id, error: { code: -32000, message: text } });

  async function attempt(timeoutMs) {
    const connection = readConnection(connectionFile);
    if (connection?.url === undefined) return DOWN;
    if (sessionId !== undefined) {
      const sent = sessionId;
      const reply = await post(connection.url, { jsonrpc: '2.0', id: `onlook-bridge-${String(++bridgeIds)}`, method: 'ping' }, sent, timeoutMs, active);
      if (reply === FORGOTTEN) forget(sent);
      else if (typeof reply !== 'object') return reply;
      else return reply.status === 200 ? CONNECTED : DOWN;
    }
    const reply = await post(connection.url, { ...initialize, id: `onlook-bridge-${String(++bridgeIds)}` }, undefined, timeoutMs, active);
    if (typeof reply !== 'object') return reply;
    if (reply.status !== 200) return DOWN;
    if (reply.sessionId === undefined) {
      sessionless = true;
      return NO_SESSION;
    }
    sessionless = false;
    sessionId = reply.sessionId;
    await post(connection.url, { jsonrpc: '2.0', method: 'notifications/initialized' }, sessionId, timeoutMs, active);
    return CONNECTED;
  }

  function connect(timeoutMs) {
    if (connecting === undefined) {
      connecting = attempt(timeoutMs).finally(() => {
        connecting = undefined;
      });
    }
    return connecting;
  }

  function forget(sent) {
    if (sessionId !== sent) return;
    sessionId = undefined;
    live = false;
  }

  function onlookShowsRunning() {
    const connection = readConnection(connectionFile);
    if (connection === undefined) return false;
    return connection.mtimeMs > failedAt || sameUserProcessAlive(connection.pid);
  }

  function wentDown(connection) {
    live = false;
    failedAt = connection?.mtimeMs ?? -1;
    if (poll !== undefined || closed || initialize === undefined) return;
    const check = async () => {
      poll = undefined;
      if (closed || live) return;
      if (onlookShowsRunning()) {
        if (await connect(checkTimeoutMs) === CONNECTED) {
          cameUp();
          return;
        }
        failedAt = readConnection(connectionFile)?.mtimeMs ?? -1;
      }
      if (!closed && !live && poll === undefined) poll = setTimeout(check, pollMs);
    };
    poll = setTimeout(check, pollMs);
  }

  function cameUp() {
    if (live) return;
    live = true;
    if (poll !== undefined) clearTimeout(poll);
    poll = undefined;
    send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
  }

  function answerDown(message, line) {
    if (message.id === undefined) return;
    if (message.method === 'initialize') {
      const requested = message.params?.protocolVersion;
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: 'onlook', title: 'Onlook', version: '0' },
          instructions: CLOSED_INSTRUCTIONS,
        },
      });
      return;
    }
    if (message.method === 'ping') send({ jsonrpc: '2.0', id: message.id, result: {} });
    else if (message.method === 'tools/list') send({ jsonrpc: '2.0', id: message.id, result: { tools: [] } });
    else if (message.method === 'tools/call') send({ jsonrpc: '2.0', id: message.id, result: { isError: true, content: [{ type: 'text', text: line }] } });
    else fail(message.id, line);
  }

  async function forward(message) {
    if (Array.isArray(message)) {
      send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: BATCH_LINE } });
      return;
    }
    const isInitialize = message.method === 'initialize';
    if (isInitialize) initialize = message;
    const deadline = Date.now() + (message.method === 'tools/call' ? toolTimeoutMs : requestTimeoutMs);
    const left = () => Math.max(0, deadline - Date.now());
    if (!isInitialize && !live && !sessionless && sessionId === undefined && initialize !== undefined) {
      let outcome = await within(connect(left()), left());
      while (outcome === TIMED_OUT && left() > 0) outcome = await within(connect(left()), left());
      if (outcome === CONNECTED) cameUp();
      else if (outcome === TIMED_OUT) {
        answerDown(message, TIMEOUT_LINE);
        wentDown(readConnection(connectionFile));
        return;
      } else if (outcome === NO_SESSION) wentDown(readConnection(connectionFile));
    }
    let connection = readConnection(connectionFile);
    const sent = isInitialize ? undefined : sessionId;
    let reply = connection?.url === undefined ? DOWN : await post(connection.url, message, sent, left(), active);
    if (reply === FORGOTTEN) {
      forget(sent);
      const outcome = await within(connect(left()), left());
      if (outcome === CONNECTED) {
        cameUp();
        connection = readConnection(connectionFile);
        reply = connection?.url === undefined ? DOWN : await post(connection.url, message, sessionId, left(), active);
      } else reply = outcome === TIMED_OUT ? TIMED_OUT : DOWN;
    }
    if (typeof reply !== 'object') {
      answerDown(message, reply === TIMED_OUT ? TIMEOUT_LINE : CLOSED_LINE);
      wentDown(connection);
      return;
    }
    if (reply.status >= 500) wentDown(connection);
    else if (isInitialize && reply.status === 200) {
      sessionId = reply.sessionId;
      sessionless = sessionId === undefined;
      if (sessionless) wentDown(connection);
      else live = true;
    } else if (!isInitialize && !live && sessionId !== undefined) cameUp();
    if (message.id === undefined || reply.status === 202) return;
    const answers = messagesIn(reply);
    if (answers.length > 0) {
      for (const answer of answers) send(answer);
      return;
    }
    fail(message.id, `Onlook couldn't answer this request (HTTP ${String(reply.status)}).`);
  }

  const inFlight = new Set();
  const lines = createInterface({ input });
  lines.on('line', (line) => {
    if (line.trim() === '') return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof message !== 'object' || message === null) return;
    const task = forward(message).finally(() => inFlight.delete(task));
    inFlight.add(task);
  });

  const done = new Promise((resolve) => {
    lines.on('close', () => {
      closed = true;
      if (poll !== undefined) clearTimeout(poll);
      for (const req of active) req.destroy();
      const url = readConnection(connectionFile)?.url;
      const ending = sessionId === undefined || url === undefined ? [] : [endSession(url, sessionId, checkTimeoutMs)];
      void Promise.allSettled([...inFlight, ...(connecting === undefined ? [] : [connecting]), ...ending]).then(() => resolve());
    });
  });

  return {
    done,
    close: () => {
      lines.close();
      return done;
    },
  };
}

function startedAsScript() {
  try {
    return process.argv[1] !== undefined && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
}

if (startedAsScript()) {
  runBridge({ input: process.stdin, output: process.stdout, connectionFile: join(dirname(fileURLToPath(import.meta.url)), 'mcp.json') });
}
