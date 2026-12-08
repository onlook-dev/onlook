import { afterAll, describe, expect, it } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { cleanupTempFixtures, makeDirWithFiles, makeWorkspaceRoot, restoreWorkspaceRoot } from '@studio/fixtures';
import { setCrashContextRecorder } from '../telemetry/index.js';
import { knownProject, rememberProject, resetWorkspaceCache } from '../workspace/store.js';
import { registerTools } from './tools.js';

afterAll(() => {
  restoreWorkspaceRoot();
  cleanupTempFixtures();
});

async function connected<T>(use: (client: Client) => Promise<T>): Promise<T> {
  const server = new McpServer({ name: 'onlook', version: '0' });
  registerTools(server, 'claude-code', { called: () => undefined }, 'claude-code');
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientSide);
  try {
    return await use(client);
  } finally {
    await client.close();
    await server.close();
  }
}

async function listed(): Promise<{ name: string; description?: string; inputSchema: { properties?: Record<string, unknown>; required?: string[] }; annotations?: { destructiveHint?: boolean } }[]> {
  return connected(async (client) => (await client.listTools()).tools as never);
}

describe('the tools an outside agent lists', () => {
  it('offers resize_frame by name, taking a Frame and its new size (ONL-3463)', async () => {
    const resize = (await listed()).find((tool) => tool.name === 'resize_frame');
    expect(resize?.description).toContain('move_frame');
    expect(Object.keys(resize?.inputSchema.properties ?? {}).sort()).toEqual(['frame_id', 'height', 'project', 'width']);
  });

  it('offers rename_project, taking a Project and its new name (ONL-3529)', async () => {
    const rename = (await listed()).find((tool) => tool.name === 'rename_project');
    expect(rename?.annotations?.destructiveHint).toBe(false);
    expect(Object.keys(rename?.inputSchema.properties ?? {}).sort()).toEqual(['name', 'project']);
  });

  it('offers delete_project_file, marked destructive (ONL-3463)', async () => {
    const remove = (await listed()).find((tool) => tool.name === 'delete_project_file');
    expect(remove?.annotations?.destructiveHint).toBe(true);
    expect(Object.keys(remove?.inputSchema.properties ?? {}).sort()).toEqual(['path', 'project']);
  });
});

describe('rename_project (ONL-3529)', () => {
  it("renames as the person does, and reports the rename as an outside agent's", async () => {
    process.env['STUDIO_WORKSPACE_ROOT'] = makeWorkspaceRoot({ name: 'mcp-rename' });
    resetWorkspaceCache();
    const worktree = makeDirWithFiles({ name: 'mcp-rename-project' });
    rememberProject({
      workspacePath: worktree,
      workspaceName: 'teal-skylark',
      branchName: 'fixture/teal-skylark',
      baseBranch: 'main',
      sourceRepoName: 'app',
      sourcePath: '/somewhere/app',
      sourceRepoRoot: '/somewhere/app',
      repoIdentity: 'fixture/mcp-rename',
      copiedEnvFiles: [],
    });
    const captured: { event: string; properties: unknown }[] = [];
    setCrashContextRecorder((event, properties) => captured.push({ event, properties }));
    try {
      const reply = await connected((client) => client.callTool({ name: 'rename_project', arguments: { project: worktree, name: 'Pricing Page' } }));
      expect(reply.isError).not.toBe(true);
    } finally {
      setCrashContextRecorder(undefined);
    }

    expect(knownProject(worktree)?.displayName).toBe('Pricing Page');
    expect(knownProject(worktree)?.displayNameSource).toBe('user');
    expect(knownProject(worktree)?.branchName).toBe('fixture/teal-skylark');
    expect(captured.filter((entry) => entry.event === 'project_renamed')).toEqual([
      { event: 'project_renamed', properties: expect.objectContaining({ by: 'outside-agent' }) },
    ]);
  });
});
