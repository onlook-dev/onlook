import { afterAll, expect, mock, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { McpConnectionFile } from './server.js';

mock.module('./bridge-source.js', () => ({ bridgeSource: undefined }));

const root = mkdtempSync(join(tmpdir(), 'mcp-index-'));
const given = { STUDIO_STATE_ROOT: root, STUDIO_MCP_PORT: '0', STUDIO_FLAGS: 'local-mcp-server,outside-agent-setup,-cloud-mcp' };
const entering = Object.keys(given).map((key) => [key, process.env[key]] as const);

afterAll(() => {
  for (const [key, value] of entering) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

test('an app that has just connected gets the first-connection paragraph at the start of its first reply, and only there', async () => {
  Object.assign(process.env, given);
  const { startOutsideAgentServer } = await import('./index.js');
  await startOutsideAgentServer();
  const { tokenUrl } = JSON.parse(readFileSync(join(root, 'mcp.json'), 'utf8')) as McpConnectionFile;
  const client = new Client({ name: 'Hermes Agent', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(tokenUrl)) as never);
  try {
    const replyTo = async (tool: string): Promise<string[]> => ((await client.callTool({ name: tool, arguments: {} })) as { content: { text: string }[] }).content.map((part) => part.text);
    const [opening, ...rest] = await replyTo('list_projects');
    expect(opening).toStartWith('Onlook has no record of');
    expect(rest).toEqual(await replyTo('list_projects'));
  } finally {
    await client.close();
  }
});
