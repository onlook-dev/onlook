import { afterEach, describe, expect, it } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { mcpClient } from '@studio/fixtures';
import { DEFAULT_MCP_PORT, MAX_REQUEST_BYTES, mcpPortFor, startMcpServer, type RunningMcpServer } from './server.js';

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

async function start(connectionFile?: string): Promise<{ server: RunningMcpServer; file: string }> {
  const file = connectionFile ?? join(mkdtempSync(join(tmpdir(), 'mcp-server-')), 'mcp.json');
  if (connectionFile === undefined) roots.push(join(file, '..'));
  const server = await startMcpServer({ port: 0, connectionFile: file, build });
  if (server === undefined) throw new Error('the server did not listen');
  running.push(server);
  return { server, file };
}

const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } };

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

  it('only POST is served', async () => {
    const { server } = await start();
    const reply = await mcpClient({ port: server.port, token: server.token }).post({ method: 'GET' });
    expect(reply.status).toBe(405);
    expect(reply.headers['allow']).toBe('POST');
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
