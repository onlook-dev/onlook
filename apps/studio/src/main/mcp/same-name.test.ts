import { afterAll, beforeEach, expect, it, mock } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { cleanupTempFixtures, gitOutput as sh, makeDirWithFiles, makeStateRoot, makeWorkspaceRoot, restoreWorkspaceRoot } from '@studio/fixtures';
import * as realHost from '../tabs/host.js';
import { seatedTabs } from '../tabs/test-support.js';

let host: ReturnType<typeof seatedTabs>;
mock.module('../tabs/host.js', () => ({ ...realHost, tabHost: () => host }));
const { registerTools } = await import('./tools.js');
const { openCanvasForProject } = await import('../canvas/index.js');
const { resetCanvasRegistryCache } = await import('../canvas/registry.js');
const { canonicalPath } = await import('../lib/canonical-path.js');
const { refreshWorkspaceAvailability, rememberProject, resetWorkspaceCache } = await import('../workspace/store.js');

const enteringStateRoot = process.env['STUDIO_STATE_ROOT'];

beforeEach(() => {
  process.env['STUDIO_WORKSPACE_ROOT'] = makeWorkspaceRoot({ name: 'mcp-same-name' });
  process.env['STUDIO_STATE_ROOT'] = makeStateRoot({ name: 'mcp-same-name-state' });
  resetWorkspaceCache();
  resetCanvasRegistryCache();
  // Only `activate` stands in: it selects the tab and loads its canvas, as the tab's own renderer does once shown.
  const seated = seatedTabs({ persistWindows: () => undefined, broadcastTabs: () => undefined });
  seated.activate = (id: string) => {
    seated.activeId = id;
    void openCanvasForProject(seated.tabById(id).workspacePath);
  };
  host = Object.assign(Object.create(realHost.TabHost.prototype), { pieces: seated.pieces });
});

afterAll(() => {
  restoreWorkspaceRoot();
  if (enteringStateRoot === undefined) delete process.env['STUDIO_STATE_ROOT'];
  else process.env['STUDIO_STATE_ROOT'] = enteringStateRoot;
  resetWorkspaceCache();
  resetCanvasRegistryCache();
  cleanupTempFixtures();
});

function project(at = join(makeDirWithFiles({ name: 'same-name' }), 'shop'), lastOpenedAt = '2026-01-01T00:00:00.000Z'): string {
  mkdirSync(at, { recursive: true });
  rememberProject({
    workspacePath: at, workspaceName: 'shop', branchName: 'main', baseBranch: 'main', sourceRepoName: 'shop',
    sourcePath: at, sourceRepoRoot: at, repoIdentity: 'github.com/a/shop', copiedEnvFiles: [], placement: 'in-place', lastOpenedAt,
  });
  return canonicalPath(at);
}

async function call(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
  const server = new McpServer({ name: 'onlook', version: '0' });
  registerTools(server, 'codex', { called: () => undefined }, 'codex', 'codex.test', 'local');
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientSide);
  try {
    const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    return { isError: result.isError === true, text: result.content.map((part) => part.text).join('\n') };
  } finally {
    await client.close();
    await server.close();
  }
}

const front = (): string => canonicalPath(host.pieces.book.tabById(host.pieces.book.selectedId).workspacePath);

it.each(['open_folder', 'open_project'])('%s reaches the folder it names while its namesake from the same repository is in front, and canvas tools work on both (ONL-3670)', async (tool) => {
  const [a, b] = [project(), project()];
  const arg = tool === 'open_folder' ? 'folder' : 'project';
  expect(await call('open_folder', { folder: a })).toMatchObject({ isError: false });
  expect(front()).toBe(a);
  expect(await call(tool, { [arg]: b })).toMatchObject({ isError: false });
  expect(front()).toBe(b);
  for (const folder of [a, b]) expect(await call('list_pages', { project: folder })).toMatchObject({ isError: false });
});

it('a worktree inside the checkout it was cut from opens as itself, though the checkout was opened later (ONL-3670)', async () => {
  const outer = project(undefined, '2026-01-02T00:00:00.000Z');
  const inner = project(join(outer, 'worktrees', 'shop'));
  for (const folder of [outer, inner, outer, inner]) {
    expect(await call('open_folder', { folder })).toMatchObject({ isError: false });
    expect(front()).toBe(folder);
  }
});

const GONE_CALLS: [string, Record<string, unknown>][] = [
  ['open_folder', {}], ['open_project', {}], ['list_pages', {}], ['get_view', {}], ['emote', { feeling: 'love' }],
  ['point_at', { frame_id: 'f1' }], ['get_project_setup', {}], ['list_project_files', {}], ['read_project_file', { path: 'kept.txt' }],
  ['write_project_file', { path: 'x.txt', content: 'x' }],
];

it.each(GONE_CALLS)('%s refuses a Project whose folder is gone, and leaves the checkout around it alone (ONL-3670)', async (tool, rest) => {
  const outer = project();
  const inner = project(join(outer, 'worktrees', 'shop'));
  await call('open_folder', { folder: outer });
  rmSync(inner, { recursive: true });
  await refreshWorkspaceAvailability();
  const named = tool === 'open_folder' ? { folder: inner } : { project: inner };
  const reply = await call(tool, { ...named, ...rest });
  expect(reply.text).toMatch(tool === 'open_folder' ? /does not exist/ : /its folder is gone/);
  expect(reply.isError).toBe(true);
  expect(existsSync(inner)).toBe(false);
  expect(readdirSync(outer)).toEqual(['worktrees']);
  expect(front()).toBe(outer);
});

it('a gone Project is still told apart from the checkout when its path was saved through a link (ONL-3670)', async () => {
  const outer = project();
  const link = join(makeDirWithFiles({ name: 'same-name-link' }), 'link');
  symlinkSync(outer, link);
  const inner = project(join(link, 'worktrees', 'shop'));
  await call('list_projects', {});
  rmSync(inner, { recursive: true });
  const reply = await call('write_project_file', { project: inner, path: 'x.txt', content: 'x' });
  expect(reply).toMatchObject({ isError: true, text: expect.stringContaining('its folder is gone') });
  expect(readdirSync(outer)).toEqual(['worktrees']);
});

it('close_tabs closes the tab of a Project whose folder is gone, never the checkout around it (ONL-3670)', async () => {
  const outer = project();
  const inner = project(join(outer, 'worktrees', 'shop'));
  for (const folder of [inner, outer]) await call('open_folder', { folder });
  rmSync(inner, { recursive: true });
  await refreshWorkspaceAvailability();
  const closed: string[] = [];
  host.closeQuietly = (id: string) => {
    closed.push(host.pieces.book.tabById(id).workspacePath);
    return Promise.resolve({ closed: true });
  };
  await call('close_tabs', { projects: [inner] });
  expect(closed.map((path) => path.endsWith('/worktrees/shop'))).toEqual([true]);
});

it("a worktree and a repository inside a checkout Onlook shows each open as themselves and get their own writes (ONL-3671)", async () => {
  const commit = ['-c', 'user.email=fixture@example.com', '-c', 'user.name=Fixture', 'commit', '--quiet', '--allow-empty', '-m', 'init'];
  const checkout = canonicalPath(makeDirWithFiles({ name: 'nested-writes' }));
  sh(checkout, ['init', '--quiet', '-b', 'main']);
  sh(checkout, commit);
  const worktree = join(checkout, '.claude', 'worktrees', 'feature');
  sh(checkout, ['worktree', 'add', '--quiet', '-b', 'feature', worktree]);
  const repository = join(checkout, 'vendor', 'widget');
  mkdirSync(repository, { recursive: true });
  sh(repository, ['init', '--quiet', '-b', 'main']);
  sh(repository, commit);

  const folders = [checkout, worktree, repository];
  for (const folder of folders) {
    expect(await call('open_folder', { folder })).toMatchObject({ isError: false });
    expect(front()).toBe(folder);
  }
  for (const folder of folders) expect(await call('write_project_file', { project: folder, path: 'note.txt', content: folder })).toMatchObject({ isError: false });
  for (const folder of folders) expect(readFileSync(join(folder, 'note.txt'), 'utf8')).toBe(folder);
});
