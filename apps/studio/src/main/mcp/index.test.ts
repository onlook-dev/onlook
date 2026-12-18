import { afterAll, beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { peekLinesForTesting, recordLinesForTesting } from '../log/index.js';
import * as telemetry from '../telemetry/index.js';
import { childEnv } from './agent-app-host.js';
import type { McpConnectionFile } from './server.js';

mock.module('./bridge-source.js', () => ({ bridgeSource: undefined }));
const sent: { event: string; properties: Record<string, unknown> }[] = [];
let isSending = true;
mock.module('../telemetry/index.js', () => ({ ...telemetry, capture: (event: string, properties: Record<string, unknown>) => {
  if (!isSending) return false;
  sent.push({ event, properties });
  return true;
} }));
const sentAs = (event: string): Record<string, unknown>[] => sent.filter((item) => item.event === event).map((item) => item.properties);

const root = mkdtempSync(join(tmpdir(), 'mcp-index-'));
const given = { STUDIO_STATE_ROOT: root, STUDIO_MCP_PORT: '0', STUDIO_FLAGS: 'local-mcp-server,-cloud-mcp' };
const entering = Object.keys(given).map((key) => [key, process.env[key]] as const);

afterAll(() => {
  for (const [key, value] of entering) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

let connection: McpConnectionFile;

const SIGNED_IN = 'an-access-token';

beforeAll(async () => {
  Object.assign(process.env, given);
  const at = Date.now();
  writeFileSync(join(root, 'mcp-connected-apps.json'), JSON.stringify({ began: { at, hasEveryApp: true }, apps: {} }));
  writeFileSync(join(root, 'mcp-sign-ins.json'), JSON.stringify({
    approvals: [{ clientId: 'local-approved', label: 'Acme rebrand review', isSelfNamed: true, approvedAt: at }],
    registered: {},
    access: { [createHash('sha256').update(SIGNED_IN).digest('base64url')]: { clientId: 'local-approved', expires: at + 60_000 } },
    refresh: {},
  }));
  const { startOutsideAgentServer } = await import('./index.js');
  await startOutsideAgentServer();
  connection = JSON.parse(readFileSync(join(root, 'mcp.json'), 'utf8')) as McpConnectionFile;
});

beforeEach(() => {
  sent.length = 0;
});

/** One `initialize`, as an app's own HTTP client sends it; answers the session's id. */
async function initialize(name: string, headers: Record<string, string> = {}, version = '1.2.3'): Promise<string> {
  const reply = await fetch(headers['authorization'] === undefined ? connection.tokenUrl : connection.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name, version } } }),
  });
  expect(reply.status).toBe(200);
  return reply.headers.get('mcp-session-id') ?? '';
}

test("Onlook's own check of Claude Code, which connects as Claude Code, is not a person's agent connecting", async () => {
  const tag = childEnv({}, { home: '/srv/people/a' })['CLAUDE_AGENT_SDK_CLIENT_APP'];
  await initialize('claude-code', { 'user-agent': `claude-code/2.1.347 (sdk-cli, client-app/${String(tag)})` });
  expect(sentAs('outside_agent_connected')).toEqual([]);

  await initialize('claude-code', { 'user-agent': 'claude-code/2.1.347 (cli)' });
  expect(sentAs('outside_agent_connected')).toEqual([expect.objectContaining({ client_kind: 'claude-code', is_first_on_mac: true })]);
});

test('a connection says which known app it was and how it was let in, and a name an agent made up leaves the Mac nowhere', async () => {
  recordLinesForTesting();
  await initialize('opencode');
  await initialize('Acme rebrand review', { authorization: `Bearer ${SIGNED_IN}` });
  expect(sentAs('outside_agent_connected')).toEqual([
    expect.objectContaining({ client_kind: 'other', client_app: 'opencode', auth: 'connection_file' }),
    expect.objectContaining({ client_kind: 'other', auth: 'sign_in' }),
  ]);
  expect(sentAs('outside_agent_connected')[1]).not.toHaveProperty('client_app');
  const logged = peekLinesForTesting().filter((line) => line.msg === 'mcp client connected');
  expect(logged.map((line) => (line as unknown as Record<string, unknown>)['client'])).toEqual(['opencode', 'other']);
  expect(JSON.stringify([sent, peekLinesForTesting()])).not.toContain('Acme');
});

test('a read of the setup guide says what read it, once per kind of reader, and never what it sent', async () => {
  recordLinesForTesting();
  const guide = `${new URL(connection.url).origin}/setup`;
  const read = (userAgent: string, init: RequestInit = {}): Promise<number> => fetch(guide, { ...init, headers: { 'user-agent': userAgent, ...init.headers } }).then((reply) => reply.status);
  expect(await read('curl/8.7.1')).toBe(200);
  expect(await read('curl/8.7.1')).toBe(200);
  expect(await read('Claude-User (claude-code/2.1.347; +https://support.anthropic.com/)')).toBe(200);
  expect(await read('Go-http-client/1.1', { method: 'HEAD' })).toBe(200);
  expect(await read('node', { headers: { origin: 'https://example.com' } })).toBe(403);
  expect(await read('Acme rebrand review/1.0')).toBe(200);
  expect(sentAs('outside_agent_setup_guide_read')).toEqual([{ reader: 'curl' }, { reader: 'claude-code' }, { reader: 'other' }]);
  expect(JSON.stringify(peekLinesForTesting())).not.toContain('Acme');
});

test('a guide read while telemetry is off is sent the next time that reader reads it with telemetry on', async () => {
  const guide = `${new URL(connection.url).origin}/setup`;
  isSending = false;
  expect((await fetch(guide, { headers: { 'user-agent': 'python-requests/2.32.3' } })).status).toBe(200);
  isSending = true;
  expect(sentAs('outside_agent_setup_guide_read')).toEqual([]);
  expect((await fetch(guide, { headers: { 'user-agent': 'python-requests/2.32.3' } })).status).toBe(200);
  expect(sentAs('outside_agent_setup_guide_read')).toEqual([{ reader: 'python' }]);
});

test('the log and the connection keep a release or prerelease version, and no other text an agent gives as one (ONL-3729)', async () => {
  recordLinesForTesting();
  for (const version of ['2.1.347', '0.172.0-alpha.1', '1.0.0-acme-rebrand', 'Acme rebrand']) await initialize('codex-mcp-client', {}, version);
  const logged = peekLinesForTesting().filter((line) => line.msg === 'mcp client connected');
  expect(logged.map((line) => (line as unknown as Record<string, unknown>)['version'])).toEqual(['2.1.347', '0.172.0-alpha.1', 'none', 'none']);
  expect(sentAs('outside_agent_connected').map((connected) => connected['client_version'])).toEqual(['2.1.347', '0.172.0-alpha.1', undefined, undefined]);
  expect(JSON.stringify(sent)).not.toContain('acme');
});

test("a call carries its session's app and id and how long it took, so it joins the connection it came through", async () => {
  const client = new Client({ name: 'opencode', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(connection.tokenUrl)) as never);
  try {
    await client.callTool({ name: 'list_projects', arguments: {} });
  } finally {
    await client.close();
  }
  const [connected] = sentAs('outside_agent_connected');
  const [called] = sentAs('outside_agent_tool_called');
  expect(connected?.['mcp_session_id']).toMatch(/^[0-9a-f-]{36}$/);
  expect(called).toEqual({ client_kind: 'other', client_app: 'opencode', tool: 'list_projects', outcome: 'ok', via: 'local', duration_ms: expect.any(Number), mcp_session_id: connected?.['mcp_session_id'], call_id: expect.stringMatching(/^[0-9a-f]{16}$/) });
  expect(Number.isInteger(called?.['duration_ms'])).toBe(true);
});

test('a call is known by its request, so one request counted twice would show as one id, and the id an app chose cannot be read back from what is sent (ONL-3612)', async () => {
  const sessionId = await initialize('opencode');
  const callWith = async (id: string | number, name: string, args: Record<string, unknown>): Promise<void> => {
    const reply = await fetch(connection.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': sessionId, 'mcp-protocol-version': '2025-06-18' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
    });
    expect(reply.status).toBe(200);
    await reply.text();
  };
  for (const id of ['acme-rebrand', 7, '7', 'acme-rebrand']) await callWith(id, 'list_projects', {});
  await callWith('acme-folder', 'open_folder', { folder: '/srv/elsewhere' });

  const calls = sentAs('outside_agent_tool_called');
  const ids = calls.map((called) => called['call_id']);
  expect(calls.map((called) => called['tool'])).toEqual(['list_projects', 'list_projects', 'list_projects', 'list_projects', 'open_folder']);
  expect(ids.every((id) => typeof id === 'string' && /^[0-9a-f]{16}$/.test(id))).toBe(true);
  expect(new Set([...ids.slice(0, 3), ids[4]]).size).toBe(4);
  expect(ids[3]).toBe(ids[0]);
  const session = String(calls[0]?.['mcp_session_id']);
  const unkeyed = [createHash('sha256'), createHmac('sha256', '')].map((hash) => hash.update(`${session}\0string:acme-rebrand`).digest('hex').slice(0, 16));
  expect(unkeyed).not.toContain(ids[0]);
  expect(JSON.stringify(sent)).not.toContain('acme');
});

test('a refused call says why in the event, and nothing the agent sent goes with it (ONL-3612)', async () => {
  const client = new Client({ name: 'opencode', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(connection.tokenUrl)) as never);
  try {
    expect(await client.callTool({ name: 'open_folder', arguments: { folder: '/srv/acme-rebrand' } })).toMatchObject({ isError: true });
  } finally {
    await client.close();
  }
  expect(sentAs('outside_agent_tool_called')).toEqual([expect.objectContaining({ tool: 'open_folder', outcome: 'error', error_reason: 'no_window' })]);
  expect(JSON.stringify(sent)).not.toContain('acme');
});

test('an app that has just connected gets the first-connection paragraph at the start of its first reply, and only there', async () => {
  const client = new Client({ name: 'Hermes Agent', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(connection.tokenUrl)) as never);
  try {
    const replyTo = async (tool: string): Promise<string[]> => ((await client.callTool({ name: tool, arguments: {} })) as { content: { text: string }[] }).content.map((part) => part.text);
    const [opening, ...rest] = await replyTo('list_projects');
    expect(opening).toStartWith('Onlook has no record of');
    expect(rest).toEqual(await replyTo('list_projects'));
  } finally {
    await client.close();
  }
});
