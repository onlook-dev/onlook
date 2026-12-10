import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { cleanupTempFixtures, makeStateRoot, makeWorkspaceRoot, restoreWorkspaceRoot } from '@studio/fixtures';
import { blankWithoutHistory, claimBlankBucket } from '../workspace/blank.js';
import { rememberProject, resetWorkspaceCache } from '../workspace/store.js';
import type { Via } from './clients.js';
import { registerTools } from './tools.js';

async function listed(): Promise<{ name: string; description?: string; inputSchema: { properties?: Record<string, unknown>; required?: string[] }; annotations?: { destructiveHint?: boolean } }[]> {
  const server = new McpServer({ name: 'onlook', version: '0' });
  registerTools(server, 'claude-code', { called: () => undefined }, 'claude-code');
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientSide);
  try {
    return (await client.listTools()).tools as never;
  } finally {
    await client.close();
    await server.close();
  }
}

describe('the tools an outside agent lists', () => {
  it('offers resize_frame by name, taking a Frame and its new size (ONL-3463)', async () => {
    const resize = (await listed()).find((tool) => tool.name === 'resize_frame');
    expect(resize?.description).toContain('move_frame');
    expect(Object.keys(resize?.inputSchema.properties ?? {}).sort()).toEqual(['frame_id', 'height', 'project', 'width']);
  });

  it('offers delete_project_file, marked destructive (ONL-3463)', async () => {
    const remove = (await listed()).find((tool) => tool.name === 'delete_project_file');
    expect(remove?.annotations?.destructiveHint).toBe(true);
    expect(Object.keys(remove?.inputSchema.properties ?? {}).sort()).toEqual(['path', 'project']);
  });
});

async function said(via: Via, tool: string, args: Record<string, unknown> = {}): Promise<string> {
  const server = new McpServer({ name: 'onlook', version: '0' });
  registerTools(server, 'claude-desktop', { called: () => undefined }, 'claude', 'claude-desktop.claude.test', via);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientSide);
  try {
    const result = (await client.callTool({ name: tool, arguments: args })) as { content: { text: string }[] };
    return result.content[0]?.text ?? '';
  } finally {
    await client.close();
    await server.close();
  }
}

function unservedBlankProject(): string {
  process.env['STUDIO_WORKSPACE_ROOT'] = makeWorkspaceRoot({ name: 'mcp-tools-relayed' });
  process.env['STUDIO_STATE_ROOT'] = makeStateRoot({ name: 'mcp-tools-relayed-state' });
  resetWorkspaceCache();
  const claimed = claimBlankBucket();
  if (!claimed.ok) throw new Error('bucket not claimed');
  const blank = blankWithoutHistory(claimed.claim);
  mkdirSync(blank.workspacePath);
  rememberProject(blank);
  return blank.workspacePath;
}

describe('what a relayed agent is told about where it runs (ONL-3607)', () => {
  const enteringStateRoot = process.env['STUDIO_STATE_ROOT'];
  afterAll(() => {
    restoreWorkspaceRoot();
    if (enteringStateRoot === undefined) delete process.env['STUDIO_STATE_ROOT'];
    else process.env['STUDIO_STATE_ROOT'] = enteringStateRoot;
    cleanupTempFixtures();
  });

  it('the guide names no local client and stands on its own about what its tools may reach', async () => {
    const relayed = await said('cloud', 'get_onlook_guide');
    expect(relayed).toContain("the person's Mac");
    expect(relayed).toContain('may not reach');
    expect(relayed).not.toContain('Linux VM');
    expect(relayed).not.toContain('Claude Desktop');
    expect(relayed).not.toContain('this Mac');
  });

  it('the guide still tells a local Claude Desktop chat about its VM', async () => {
    expect(await said('local', 'get_onlook_guide')).toContain('Linux VM');
  });

  it("create_project's reply speaks of the person's Mac, not this one", async () => {
    const files = { 'index.html': '<!doctype html>', 'INDEX.html': '<!doctype html>' };
    expect(await said('cloud', 'create_project', { name: 'Page', files })).toContain("the person's Mac");
    expect(await said('local', 'create_project', { name: 'Page', files })).toContain('this Mac');
  });

  it('a file tool refused in a Project assumes nothing about what its own tools reach', async () => {
    const project = unservedBlankProject();
    const args = { project, path: 'index.html', content: 'x' };
    const relayed = await said('cloud', 'write_project_file', args);
    expect(relayed).toContain('If your own tools reach');
    expect(relayed).not.toContain('this Mac');
    expect(await said('local', 'write_project_file', args)).toContain("can't reach this Mac");
  });
});
