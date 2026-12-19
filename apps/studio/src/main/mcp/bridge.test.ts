import { afterEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { DEFAULT_REQUEST_TIMEOUT_MSEC } from '@modelcontextprotocol/sdk/shared/protocol.js';
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';
import { CLOSED_INSTRUCTIONS, CLOSED_LINE, PROTOCOL_VERSIONS, TIMEOUT_LINE, TOOL_TIMEOUT_MS, runBridge } from './bridge.mjs';
import { sessionPolicy } from './clients.js';
import { isOfferedTool } from './offered.js';
import { startMcpServer, type McpServerOptions, type RunningMcpServer } from './server.js';

const running: RunningMcpServer[] = [];
const stubs: Server[] = [];
const roots: string[] = [];
const bridges: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(bridges.splice(0).map((close) => close()));
  await Promise.all(running.splice(0).map((server) => server.close()));
  for (const stub of stubs.splice(0)) {
    stub.closeAllConnections();
    stub.close();
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function connectionFile(): string {
  const root = mkdtempSync(join(tmpdir(), 'mcp-bridge-'));
  roots.push(root);
  return join(root, 'mcp.json');
}

async function onlook(file: string, connected: string[] = [], sessions: Pick<McpServerOptions, 'sessionIdFor' | 'isCurrentSession'> = {}): Promise<RunningMcpServer> {
  const server = await startMcpServer({
    ...sessions,
    port: 0,
    connectionFile: file,
    build: () => {
      const mcp = new McpServer({ name: 'onlook', version: '1' });
      mcp.registerTool('ping', { description: 'Answers pong.' }, () => Promise.resolve({ content: [{ type: 'text' as const, text: 'pong' }] }));
      return mcp;
    },
    onConnect: (client) => connected.push(client.name),
  });
  if (server.phase !== 'listening') throw new Error('the server did not listen');
  running.push(server);
  return server;
}

async function stub(file: string, pid: number, answer: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ requests: () => number }> {
  let count = 0;
  const server = createServer((req, res) => {
    if (req.method === 'DELETE') {
      res.writeHead(200).end();
      return;
    }
    count += 1;
    answer(req, res);
  });
  stubs.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  writeFileSync(file, JSON.stringify({ tokenUrl: `http://127.0.0.1:${String(port)}/mcp/token`, pid }));
  return { requests: () => count };
}

const deadPid = (): number => {
  const pid = spawnSync('true').pid;
  if (pid === undefined) throw new Error('no pid');
  return pid;
};

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Message {
  id?: number | string | null;
  method?: string;
  result?: Record<string, unknown>;
  error?: { message: string };
}

type BridgeOptions = Partial<{ pollMs: number; requestTimeoutMs: number; toolTimeoutMs: number; checkTimeoutMs: number }>;

function client(file: string, options: BridgeOptions = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const bridge = runBridge({ input, output, connectionFile: file, pollMs: 10, ...options });
  const end = () => {
    input.end();
    return bridge.done;
  };
  bridges.push(end);
  const seen: Message[] = [];
  const waiters: Array<{ match: (message: Message) => boolean; resolve: (message: Message) => void }> = [];
  let buffered = '';
  output.on('data', (chunk: Buffer) => {
    buffered += chunk.toString('utf8');
    let at = buffered.indexOf('\n');
    while (at >= 0) {
      const message = JSON.parse(buffered.slice(0, at)) as Message;
      buffered = buffered.slice(at + 1);
      seen.push(message);
      for (const waiter of waiters.splice(0)) {
        if (waiter.match(message)) waiter.resolve(message);
        else waiters.push(waiter);
      }
      at = buffered.indexOf('\n');
    }
  });
  const next = (match: (message: Message) => boolean): Promise<Message> => {
    const already = seen.find(match);
    return already !== undefined ? Promise.resolve(already) : new Promise((resolve) => waiters.push({ match, resolve }));
  };
  let id = 0;
  const call = (method: string, params: Record<string, unknown> = {}): Promise<Message> => {
    id += 1;
    const sent = id;
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: sent, method, params })}\n`);
    return next((message) => message.id === sent);
  };
  const raw = (line: string) => input.write(`${line}\n`);
  const initialize = async (protocolVersion = '2025-06-18') => {
    const reply = await call('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'claude-ai', version: '1' } });
    raw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    return reply;
  };
  const toolText = (reply: Message) => ((reply.result?.['content'] as Array<{ text: string }> | undefined) ?? [])[0]?.text;
  const listChanged = () => seen.filter((message) => message.method === 'notifications/tools/list_changed').length;
  return { call, raw, initialize, next, toolText, listChanged, end };
}

const toolNames = (reply: Message) => ((reply.result?.['tools'] ?? []) as Array<{ name: string }>).map((tool) => tool.name);

describe('the stdio bridge', () => {
  it('carries a session to Onlook using only the connection file beside it', async () => {
    const file = connectionFile();
    const connected: string[] = [];
    await onlook(file, connected);
    const desktop = client(file);
    expect((await desktop.initialize()).result?.['serverInfo']).toMatchObject({ name: 'onlook' });
    expect(toolNames(await desktop.call('tools/list'))).toEqual(['ping']);
    expect(desktop.toolText(await desktop.call('tools/call', { name: 'ping', arguments: {} }))).toBe('pong');
    expect(connected).toEqual(['claude-ai']);
  });

  it('with Onlook closed, answers at once: no tools, and one line on each call', async () => {
    const desktop = client(connectionFile());
    expect((await desktop.initialize()).result?.['instructions']).toBe(CLOSED_INSTRUCTIONS);
    expect(toolNames(await desktop.call('tools/list'))).toEqual([]);
    const reply = await desktop.call('tools/call', { name: 'list_projects', arguments: {} });
    expect(reply.result?.['isError']).toBe(true);
    expect(desktop.toolText(reply)).toBe(CLOSED_LINE);
    expect((await desktop.call('ping')).result).toEqual({});
  });

  it('points the agent at tools the server offers when Onlook is closed or slow', () => {
    for (const text of [CLOSED_INSTRUCTIONS, TIMEOUT_LINE]) {
      const named = text.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? [];
      expect(named.length).toBeGreaterThan(0);
      expect(named.filter((name) => !isOfferedTool(name))).toEqual([]);
    }
  });

  it('ends a tool call itself before an MCP client would give up on it', () => {
    expect(TOOL_TIMEOUT_MS).toBeLessThan(DEFAULT_REQUEST_TIMEOUT_MSEC);
  });

  it('with Onlook closed, agrees on a protocol version the server supports', async () => {
    expect(PROTOCOL_VERSIONS).toEqual(SUPPORTED_PROTOCOL_VERSIONS);
    const known = client(connectionFile());
    expect((await known.initialize('2025-06-18')).result?.['protocolVersion']).toBe('2025-06-18');
    const unknown = client(connectionFile());
    expect((await unknown.initialize('2099-01-01')).result?.['protocolVersion']).toBe(SUPPORTED_PROTOCOL_VERSIONS[0]);
  });

  it('answers a batch with an error instead of silence', async () => {
    const file = connectionFile();
    await onlook(file);
    const desktop = client(file);
    await desktop.initialize();
    desktop.raw(JSON.stringify([{ jsonrpc: '2.0', id: 'a', method: 'ping' }]));
    expect((await desktop.next((message) => message.id === null)).error?.message).toBeString();
  });

  it('when Onlook opens after the client connected, it introduces the client and says the tool list changed', async () => {
    const file = connectionFile();
    const desktop = client(file);
    await desktop.initialize();
    const connected: string[] = [];
    await onlook(file, connected);
    await desktop.next((message) => message.method === 'notifications/tools/list_changed');
    expect(connected).toEqual(['claude-ai']);
    expect(toolNames(await desktop.call('tools/list'))).toEqual(['ping']);
  });

  it('introduces the client once when several calls arrive as Onlook comes up', async () => {
    const file = connectionFile();
    const desktop = client(file, { pollMs: 60_000 });
    await desktop.initialize();
    const connected: string[] = [];
    await onlook(file, connected);
    const lists = await Promise.all([desktop.call('tools/list'), desktop.call('tools/list'), desktop.call('tools/list')]);
    expect(lists.map(toolNames)).toEqual([['ping'], ['ping'], ['ping']]);
    expect(connected).toEqual(['claude-ai']);
  });

  it('after Onlook restarts on another port with a new token, the next call works without initializing again', async () => {
    const file = connectionFile();
    const first = await onlook(file);
    const desktop = client(file);
    await desktop.initialize();
    await first.close();
    running.splice(running.indexOf(first), 1);
    expect(desktop.toolText(await desktop.call('tools/call', { name: 'ping', arguments: {} }))).toBe(CLOSED_LINE);
    rmSync(file);
    const second = await onlook(file);
    expect(second.port).not.toBe(first.port);
    expect(second.token).not.toBe(first.token);
    expect(desktop.toolText(await desktop.call('tools/call', { name: 'ping', arguments: {} }))).toBe('pong');
    expect(desktop.listChanged()).toBe(1);
  });

  it('when Onlook no longer knows its session, as after an update changed the tools, initializes again, retries the call and says the tool list changed', async () => {
    const file = connectionFile();
    const connected: string[] = [];
    let shown = 'before';
    await onlook(file, connected, sessionPolicy(() => Promise.resolve(shown)));
    const desktop = client(file, { pollMs: 60_000 });
    await desktop.initialize();
    expect(desktop.toolText(await desktop.call('tools/call', { name: 'ping', arguments: {} }))).toBe('pong');
    shown = 'after';
    expect(desktop.toolText(await desktop.call('tools/call', { name: 'ping', arguments: {} }))).toBe('pong');
    expect(desktop.listChanged()).toBe(1);
    expect(connected).toEqual(['claude-ai', 'claude-ai']);
    expect(desktop.toolText(await desktop.call('tools/call', { name: 'ping', arguments: {} }))).toBe('pong');
    expect(connected).toEqual(['claude-ai', 'claude-ai']);
  });

  it('when Onlook comes back no longer knowing its session, initializes again from its own check, before any call', async () => {
    const file = connectionFile();
    const connected: string[] = [];
    let shown = 'before';
    const first = await onlook(file, connected, sessionPolicy(() => Promise.resolve(shown)));
    const desktop = client(file);
    await desktop.initialize();
    await first.close();
    running.splice(running.indexOf(first), 1);
    expect(desktop.toolText(await desktop.call('tools/call', { name: 'ping', arguments: {} }))).toBe(CLOSED_LINE);
    shown = 'after';
    rmSync(file);
    await onlook(file, connected, sessionPolicy(() => Promise.resolve(shown)));
    await Promise.race([desktop.next((message) => message.method === 'notifications/tools/list_changed'), settle(2_000)]);
    expect(desktop.listChanged()).toBe(1);
    expect(connected).toEqual(['claude-ai', 'claude-ai']);
  });

  it('ends a call that a listener never answers, and exits when its input closes', async () => {
    const file = connectionFile();
    await stub(file, process.pid, () => undefined);
    const desktop = client(file, { requestTimeoutMs: 50, toolTimeoutMs: 50, checkTimeoutMs: 50 });
    await desktop.initialize();
    expect(desktop.toolText(await desktop.call('tools/call', { name: 'ping', arguments: {} }))).toBe(TIMEOUT_LINE);
    const exited = await Promise.race([desktop.end().then(() => 'exited'), settle(1_000).then(() => 'still running')]);
    expect(exited).toBe('exited');
  });

  it("closes its session with Onlook when its client goes away, so the agent's cursor and following go too", async () => {
    const file = connectionFile();
    const ended: string[] = [];
    const server = await startMcpServer({
      port: 0,
      connectionFile: file,
      build: () => new McpServer({ name: 'onlook', version: '1' }),
      sessionIdFor: () => 'claude-desktop.1',
      onSessionEnd: (sessionId) => ended.push(sessionId),
    });
    if (server.phase !== 'listening') throw new Error('the server did not listen');
    running.push(server);
    const desktop = client(file);
    await desktop.initialize();
    await desktop.end();
    expect(ended).toEqual(['claude-desktop.1']);
  });

  it('stays connected only through an initialize that gave it a session, so Onlook keeps knowing the client', async () => {
    const file = connectionFile();
    let hangs = 2;
    const sessions: Array<string | undefined> = [];
    await stub(file, process.pid, (req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => {
        body += chunk.toString('utf8');
      });
      req.on('end', () => {
        const message = JSON.parse(body) as { id?: number | string; method: string };
        if (message.method === 'initialize') {
          if (hangs > 0) {
            hangs -= 1;
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'claude-desktop.1' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }));
          return;
        }
        if (message.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        if (message.method === 'tools/call') sessions.push(req.headers['mcp-session-id'] as string | undefined);
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'pong' }] } }));
      });
    });
    const desktop = client(file, { pollMs: 60_000, requestTimeoutMs: 50, checkTimeoutMs: 50 });
    await desktop.initialize();
    expect(desktop.toolText(await desktop.call('tools/call', { name: 'ping', arguments: {} }))).toBe('pong');
    expect(desktop.toolText(await desktop.call('tools/call', { name: 'ping', arguments: {} }))).toBe('pong');
    expect(sessions.at(-1)).toBe('claude-desktop.1');
  });

  it('without a session from Onlook, checks again in the background instead of introducing itself before every call', async () => {
    const file = connectionFile();
    let initializes = 0;
    await stub(file, process.pid, (req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => {
        body += chunk.toString('utf8');
      });
      req.on('end', () => {
        const message = JSON.parse(body) as { id?: number | string; method: string };
        if (message.method === 'initialize') initializes += 1;
        if (message.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'pong' }] } }));
      });
    });
    const desktop = client(file, { pollMs: 100 });
    await desktop.initialize();
    expect(desktop.toolText(await desktop.call('tools/call', { name: 'ping', arguments: {} }))).toBe('pong');
    expect(desktop.toolText(await desktop.call('tools/call', { name: 'ping', arguments: {} }))).toBe('pong');
    expect(initializes).toBe(1);
    await settle(250);
    expect(initializes).toBeGreaterThan(1);
    expect(initializes).toBeLessThanOrEqual(4);
    expect(desktop.listChanged()).toBe(0);
  });

  it('answers a call within one deadline even when connecting first takes it all', async () => {
    const file = connectionFile();
    let initializes = 0;
    let calls = 0;
    await stub(file, process.pid, (req) => {
      let body = '';
      req.on('data', (chunk: Buffer) => {
        body += chunk.toString('utf8');
      });
      req.on('end', () => {
        const message = JSON.parse(body) as { method: string };
        if (message.method === 'initialize') initializes += 1;
        if (message.method === 'tools/call') calls += 1;
      });
    });
    const desktop = client(file, { pollMs: 60_000, requestTimeoutMs: 200, toolTimeoutMs: 300, checkTimeoutMs: 200 });
    await desktop.initialize();
    const started = performance.now();
    const replies = await Promise.all([1, 2, 3].map(() => desktop.call('tools/call', { name: 'ping', arguments: {} })));
    expect(performance.now() - started).toBeLessThan(300 + 100);
    expect(replies.map(desktop.toolText)).toEqual([TIMEOUT_LINE, TIMEOUT_LINE, TIMEOUT_LINE]);
    expect(calls).toBe(0);
    expect(initializes).toBe(3);
  });

  it('checks for Onlook in the background only once the same user shows Onlook is running', async () => {
    const file = connectionFile();
    const listener = await stub(file, deadPid(), (_req, res) => res.writeHead(404).end());
    const desktop = client(file);
    await desktop.initialize();
    await settle(50);
    const afterClientCalls = listener.requests();
    await settle(150);
    expect(listener.requests()).toBe(afterClientCalls);
    const written = JSON.parse(await Bun.file(file).text()) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify(written));
    await settle(150);
    expect(listener.requests()).toBeGreaterThan(afterClientCalls);
  });

  it('passes on the error Onlook sends when it fails, and checks again in the background', async () => {
    const file = connectionFile();
    const listener = await stub(file, process.pid, (_req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'Onlook broke' } }));
    });
    const desktop = client(file);
    expect((await desktop.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-ai', version: '1' } })).error?.message).toBe('Onlook broke');
    const afterInitialize = listener.requests();
    await settle(150);
    expect(listener.requests()).toBeGreaterThan(afterInitialize);
  });
});
