import { afterEach, describe, expect, it } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { mcpClient } from '@studio/fixtures';
import { peekLinesForTesting, recordLinesForTesting, resetLogForTesting } from '../log/index.js';
import { setupGuide } from './setup-guide.js';
import { DEFAULT_MCP_PORT, MAX_REQUEST_BYTES, mcpPortFor, startMcpServer, type McpServerOptions, type RunningMcpServer } from './server.js';

const running: RunningMcpServer[] = [];
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map((server) => server.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function build(): McpServer {
  const server = new McpServer({ name: 'test', version: '0' });
  server.registerTool('ping', { description: 'Answers pong.' }, () => Promise.resolve({ content: [{ type: 'text' as const, text: 'pong' }] }));
  return server;
}

async function start(connectionFile?: string, sessions: Pick<McpServerOptions, 'sessionIdFor' | 'isCurrentSession' | 'onSessionEnd'> = {}): Promise<{ server: RunningMcpServer; file: string }> {
  const file = connectionFile ?? join(mkdtempSync(join(tmpdir(), 'mcp-server-')), 'mcp.json');
  if (connectionFile === undefined) roots.push(join(file, '..'));
  const server = await startMcpServer({ port: 0, connectionFile: file, build, ...sessions });
  if (server.phase !== 'listening') throw new Error('the server did not listen');
  running.push(server);
  return { server, file };
}

const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } };

it('reports an occupied port without replacing the existing connection file, then listens once the port is free', async () => {
  const { server, file } = await start();
  const original = readFileSync(file, 'utf8');
  const options = { port: server.port, connectionFile: file, build };
  expect(await startMcpServer(options)).toEqual({ phase: 'failed', failure: { port: server.port, reason: 'port-in-use' } });
  expect(readFileSync(file, 'utf8')).toBe(original);
  await server.close();
  running.pop();
  const restarted = await startMcpServer(options);
  if (restarted.phase !== 'listening') throw new Error('the port did not become available');
  running.push(restarted);
  expect(restarted.port).toBe(server.port);
});

describe('which port the server listens on', () => {
  const unset = { mcpPort: undefined, stateRoot: undefined, agentHeadless: undefined };

  it('none while the flag is off, whatever is asked', () => {
    expect(mcpPortFor({ enabled: false, packaged: true, switches: { ...unset, mcpPort: '4000' } })).toBeUndefined();
  });

  it('a packaged build takes the default port; a development build listens only when a port is named', () => {
    expect(mcpPortFor({ enabled: true, packaged: true, switches: unset })).toBe(DEFAULT_MCP_PORT);
    expect(mcpPortFor({ enabled: true, packaged: false, switches: unset })).toBeUndefined();
    expect(mcpPortFor({ enabled: true, packaged: false, switches: { ...unset, mcpPort: '0' } })).toBe(0);
    expect(mcpPortFor({ enabled: true, packaged: false, switches: { ...unset, mcpPort: 'next' } })).toBeUndefined();
  });

  it('a packaged launch that skips the single-instance lock listens only when a port is named, so it never takes the installed app\'s', () => {
    for (const bypass of [{ stateRoot: '/scratch/state' }, { agentHeadless: '1' }]) {
      expect(mcpPortFor({ enabled: true, packaged: true, switches: { ...unset, ...bypass } })).toBeUndefined();
      expect(mcpPortFor({ enabled: true, packaged: true, switches: { ...unset, ...bypass, mcpPort: '0' } })).toBe(0);
    }
  });
});

describe('who the server answers', () => {
  it('a client with the token initializes, lists tools and calls one', async () => {
    const { server } = await start();
    const client = mcpClient({ port: server.port, token: server.token });
    expect((await client.initialize()).status).toBe(200);
    expect(client.sessionId).toBeString();
    expect((await client.listTools()).map((tool) => tool.name)).toEqual(['ping']);
    expect((await client.callTool('ping')).text).toBe('pong');
  });

  it('the token in the path stands in for the header', async () => {
    const { server } = await start();
    const client = mcpClient({ port: server.port, token: server.token });
    const reply = await client.post({ path: `/mcp/${server.token}`, headers: { authorization: undefined }, body: initialize });
    expect(reply.status).toBe(200);
  });

  it('a request without the token gets a bare 404', async () => {
    const { server } = await start();
    const reply = await mcpClient({ port: server.port, token: server.token }).post({ headers: { authorization: undefined }, body: initialize });
    expect(reply).toMatchObject({ status: 404, body: undefined });
  });

  it('a wrong token of the right length gets a 404', async () => {
    const { server } = await start();
    const wrong = `${server.token.slice(0, -1)}${server.token.endsWith('A') ? 'B' : 'A'}`;
    expect((await mcpClient({ port: server.port, token: wrong }).post({ body: initialize })).status).toBe(404);
  });

  it('a Host other than this machine gets a 404, as a rebound web page would send', async () => {
    const { server } = await start();
    const client = mcpClient({ port: server.port, token: server.token });
    expect((await client.post({ headers: { host: `example.com:${String(server.port)}` }, body: initialize })).status).toBe(404);
    expect((await client.post({ headers: { host: `localhost:${String(server.port)}` }, body: initialize })).status).toBe(200);
  });

  it('any Origin gets a 403, a local one included', async () => {
    const { server } = await start();
    const client = mcpClient({ port: server.port, token: server.token });
    expect((await client.post({ headers: { origin: `http://127.0.0.1:${String(server.port)}` }, body: initialize })).status).toBe(403);
  });

  it('only POST is served, and DELETE, which closes a session', async () => {
    const { server } = await start();
    const reply = await mcpClient({ port: server.port, token: server.token }).post({ method: 'GET' });
    expect(reply.status).toBe(405);
    expect(reply.headers['allow']).toBe('POST, DELETE');
  });

  it('a client closing its session is heard once, by its session id; a DELETE naming no session closes nothing', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'mcp-server-')), 'mcp.json');
    roots.push(join(file, '..'));
    const ended: string[] = [];
    const server = await startMcpServer({ port: 0, connectionFile: file, build, onSessionEnd: (sessionId) => ended.push(sessionId) });
    if (server.phase !== 'listening') throw new Error('the server did not listen');
    running.push(server);
    const client = mcpClient({ port: server.port, token: server.token });
    expect((await client.post({ method: 'DELETE', headers: { 'mcp-session-id': 'codex.abc' } })).status).toBe(200);
    expect((await client.post({ method: 'DELETE' })).status).toBe(400);
    expect(ended).toEqual(['codex.abc']);
  });

  it('a body that declares more than the limit is refused before it is read', async () => {
    const { server } = await start();
    const reply = await mcpClient({ port: server.port, token: server.token }).post({
      headers: { 'content-length': String(MAX_REQUEST_BYTES + 1) },
      raw: JSON.stringify(initialize),
    });
    expect(reply.status).toBe(413);
  });

  it('a body that grows past the limit without declaring its length is refused', async () => {
    const { server } = await start();
    const raw = JSON.stringify({ ...initialize, padding: 'x'.repeat(MAX_REQUEST_BYTES) });
    expect((await mcpClient({ port: server.port, token: server.token }).post({ headers: { 'content-length': undefined, 'transfer-encoding': 'chunked' }, raw })).status).toBe(413);
  });

  it('a session this run never issued is still served, so a client keeps working after Onlook restarts', async () => {
    const { server } = await start();
    const reply = await mcpClient({ port: server.port, token: server.token }).post({
      headers: { 'mcp-session-id': 'issued-before-a-restart' },
      body: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    });
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ result: { tools: [{ name: 'ping' }] } });
  });

  describe('a session issued for what a client was shown', () => {
    const sessions = { sessionIdFor: () => 'shown-now.1', isCurrentSession: (id: string) => Promise.resolve(id.startsWith('shown-now.')) };
    const listTools = { jsonrpc: '2.0', id: 2, method: 'tools/list' };

    it('is served after a restart while the client would still be shown the same tools', async () => {
      const { server } = await start(undefined, sessions);
      const reply = await mcpClient({ port: server.port, token: server.token }).post({ headers: { 'mcp-session-id': 'shown-now.before-a-restart' }, body: listTools });
      expect(reply.status).toBe(200);
    });

    it('gets a 404 once they changed, so the client initializes again and lists the new ones', async () => {
      const { server } = await start(undefined, sessions);
      const reply = await mcpClient({ port: server.port, token: server.token }).post({ headers: { 'mcp-session-id': 'shown-before.1' }, body: listTools });
      expect(reply.status).toBe(404);
      expect(reply.body).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32001 } });
    });

    it('ends the stale session it refuses, so following and its cursor do not stay with an id the client has dropped', async () => {
      const ended: string[] = [];
      const { server } = await start(undefined, { ...sessions, onSessionEnd: (id) => ended.push(id) });
      const client = mcpClient({ port: server.port, token: server.token });
      await client.post({ headers: { 'mcp-session-id': 'shown-now.1' }, body: listTools });
      expect(ended).toEqual([]);
      const reply = await client.post({ headers: { 'mcp-session-id': 'shown-before.1' }, body: listTools });
      expect(reply.status).toBe(404);
      expect(ended).toEqual(['shown-before.1']);
    });

    it('tells who issues the id whether the client said it initializes again on a 404, as the bridge does', async () => {
      const said: boolean[] = [];
      const { server } = await start(undefined, { sessionIdFor: (_client, request) => { said.push(request.reinitializes); return 'shown-now.1'; } });
      const client = mcpClient({ port: server.port, token: server.token });
      await client.post({ body: initialize });
      await client.post({ headers: { 'onlook-reinitializes': '1' }, body: initialize });
      expect(said).toEqual([false, true]);
    });

    it('logs a refused token even right after a stale session was refused', async () => {
      recordLinesForTesting();
      try {
        const { server } = await start(undefined, sessions);
        await mcpClient({ port: server.port, token: server.token }).post({ headers: { 'mcp-session-id': 'shown-before.1' }, body: listTools });
        await mcpClient({ port: server.port, token: `${server.token.slice(0, -1)}${server.token.endsWith('A') ? 'B' : 'A'}` }).post({ body: initialize });
        const reasons = peekLinesForTesting().filter((line) => line.msg === 'mcp request refused').map((line) => line['reason']);
        expect(reasons).toEqual(['stale-session', 'wrong-token']);
      } finally {
        resetLogForTesting();
      }
    });

    it('does not stand in the way of a request without one, or of initializing', async () => {
      const { server } = await start(undefined, sessions);
      const client = mcpClient({ port: server.port, token: server.token });
      expect((await client.post({ body: listTools })).status).toBe(200);
      expect((await client.post({ headers: { 'mcp-session-id': 'shown-before.1' }, body: initialize })).status).toBe(200);
    });
  });
});

describe('the connection file', () => {
  it('is readable only by its owner and keeps its token across starts', async () => {
    const first = await start();
    expect(statSync(first.file).mode & 0o777).toBe(0o600);
    await first.server.close();
    running.splice(0);
    chmodSync(first.file, 0o644);
    const second = await start(first.file);
    expect(second.server.token).toBe(first.server.token);
    expect(statSync(first.file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(first.file, 'utf8'))).toMatchObject({ token: first.server.token, port: second.server.port });
  });

  it('names the process serving it, so a bridge can tell Onlook is running before it sends the token', async () => {
    const { file } = await start();
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ pid: process.pid });
  });

  it('a file whose token is not one Onlook made gets a new token', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mcp-server-'));
    roots.push(root);
    const file = join(root, 'mcp.json');
    writeFileSync(file, JSON.stringify({ token: 'short' }));
    const { server } = await start(file);
    expect(server.token).not.toBe('short');
    expect(server.token).toHaveLength(32);
  });
});

describe('the setup guide', () => {
  async function withGuide(guide: McpServerOptions['guide']): Promise<{ server: RunningMcpServer; file: string }> {
    const file = join(mkdtempSync(join(tmpdir(), 'mcp-server-')), 'mcp.json');
    roots.push(join(file, '..'));
    const server = await startMcpServer({ port: 0, connectionFile: file, build, guide });
    if (server.phase !== 'listening') throw new Error('the server did not listen');
    running.push(server);
    return { server, file };
  }

  it('is read without the token, names the real address and the connection file, and never carries the token', async () => {
    let file = '';
    const started = await withGuide((connection) => setupGuide({ url: connection.url, connectionFile: file }));
    file = started.file;
    const reply = await fetch(`http://127.0.0.1:${String(started.server.port)}/setup`);
    const guide = await reply.text();
    expect([reply.status, reply.headers.get('content-type')]).toEqual([200, 'text/markdown; charset=utf-8']);
    expect(guide).toContain(`http://127.0.0.1:${String(started.server.port)}/mcp`);
    expect(guide).toContain(file);
    expect(guide).not.toContain(started.server.token);
  });

  it('is not served to a web page or under another host name, and is only read', async () => {
    const { server } = await withGuide(() => 'guide');
    const at = `http://127.0.0.1:${String(server.port)}/setup`;
    expect((await fetch(at)).status).toBe(200);
    expect((await fetch(at, { headers: { origin: 'https://example.com' } })).status).toBe(403);
    expect((await fetch(at, { headers: { host: 'attacker.example' } })).status).toBe(404);
    expect((await fetch(at, { method: 'POST' })).status).toBe(405);
  });

  it('is not served while the guide is off', async () => {
    const { server } = await withGuide(() => undefined);
    expect((await fetch(`http://127.0.0.1:${String(server.port)}/setup`)).status).toBe(404);
  });
});
