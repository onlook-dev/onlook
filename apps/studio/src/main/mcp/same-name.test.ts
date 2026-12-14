import { afterAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { cleanupTempFixtures, gitOutput as sh, makeDirWithFiles, makeStateRoot, makeWorkspaceRoot, restoreWorkspaceRoot } from '@studio/fixtures';
import * as realHost from '../tabs/host.js';
import { seatedTabs } from '../tabs/test-support.js';
import type { OutsideAgentCallEnd, OutsideAgentErrorReason } from '../telemetry/events.js';

let host: ReturnType<typeof seatedTabs>;
mock.module('../tabs/host.js', () => ({ ...realHost, tabHost: () => host }));
const { registerTools } = await import('./tools.js');
const { openCanvasForProject } = await import('../canvas/index.js');
const { resetCanvasRegistryCache } = await import('../canvas/registry.js');
const { canonicalPath } = await import('../lib/canonical-path.js');
const { refreshWorkspaceAvailability, rememberProject, resetWorkspaceCache } = await import('../workspace/store.js');

const workspaceStore = await import('../workspace/store.js');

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

let counted: OutsideAgentCallEnd | undefined;
let sentKeys: string[] = [];

async function call(name: string, args: Record<string, unknown>, via: 'local' | 'cloud' = 'local'): Promise<{ isError: boolean; text: string }> {
  counted = undefined;
  const server = new McpServer({ name: 'onlook', version: '0' });
  registerTools(server, 'codex', { called: (_tool, ended) => { counted = ended; } }, 'codex', 'codex.test', via);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientSide);
  try {
    const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    sentKeys = Object.keys(result).sort();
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

it('open_folder counts why it refused, apart from a throw, and the agent is sent only the reply (ONL-3612)', async () => {
  const loose = makeDirWithFiles({ name: 'loose', files: { 'notes.txt': 'x' } });
  const refusals = [[loose, 'needs_git_init'], [join(loose, 'gone'), 'path_missing'], ['loose', 'invalid_input'], ['/', 'forbidden_folder']] as const;
  for (const [folder, error_reason] of refusals) {
    expect(await call('open_folder', { folder })).toMatchObject({ isError: true });
    expect(counted).toStrictEqual({ outcome: 'error', error_reason });
    expect(sentKeys).toEqual(['content', 'isError']);
  }

  expect(await call('open_folder', { folder: project() })).toMatchObject({ isError: false });
  expect(counted).toStrictEqual({ outcome: 'ok' });

  const broken = spyOn(workspaceStore, 'projectRoots').mockImplementation(() => { throw new Error('unreadable'); });
  expect(await call('list_pages', { project: loose })).toMatchObject({ isError: true });
  expect(counted).toStrictEqual({ outcome: 'error', error_reason: 'threw' });
  broken.mockRestore();

  host.holdsAgentReveals = () => { throw new Error('unexpected'); };
  expect(await call('open_folder', { folder: project() })).toMatchObject({ isError: true });
  expect(counted).toStrictEqual({ outcome: 'error', error_reason: 'threw' });
});

it('each tool counts its own reason: looking inside a Frame says what was wrong, any other canvas tool only that it was refused (ONL-3612)', async () => {
  const at = project();
  await call('open_folder', { folder: at });
  const made = await call('create_frame', { project: at, url: 'http://localhost:3000', name: 'Home' });
  expect(made).toMatchObject({ isError: false });
  const frame_id = /"id":"([^"]+)"/.exec(made.text)![1]!;
  const text_id = /"id":"([^"]+)"/.exec((await call('create_text', { project: at, text: 'Notes' })).text)![1]!;
  const page_id = /"id":"([^"]+)"/.exec((await call('create_page', { project: at, name: 'Later' })).text)![1]!;
  const elsewhere = /"id":"([^"]+)"/.exec((await call('create_frame', { project: at, url: 'http://localhost:3000', name: 'Later', page_id })).text)![1]!;
  const looks: [string, Record<string, unknown>][] = [['evaluate_in_frame', { script: '1' }], ['read_frame', {}], ['capture_frame', {}]];
  const refusals: [string, Record<string, unknown>, OutsideAgentErrorReason][] = [
    ...looks.flatMap(([tool, rest]): [string, Record<string, unknown>, OutsideAgentErrorReason][] => [
      [tool, { ...rest, frame_id: 'gone' }, 'not_found'],
      [tool, { ...rest, frame_id: text_id }, 'not_found'],
      [tool, { ...rest, frame_id }, 'frame_not_loaded'],
    ]),
    ['evaluate_in_frame', { script: '1', frame_id: elsewhere }, 'frame_on_other_page'],
    ['read_frame', { frame_id: elsewhere }, 'frame_on_other_page'],
    ['point_at', { frame_id: 'gone' }, 'not_found'],
    ['rename_frame', { frame_id: 'gone', name: 'x' }, 'canvas_refused'],
    ['resize_frame', { frame_id }, 'invalid_input'],
    ['run_project_setup', { action: 'start' }, 'not_allowed'],
    ['read_project_file', { path: 'gone.txt' }, 'not_found'],
    ['read_project_file', { path: '.git/config' }, 'not_allowed'],
    ['write_project_file', { path: 'pages/', content: 'x' }, 'invalid_input'],
  ];
  for (const [tool, rest, error_reason] of refusals) {
    const { isError } = await call(tool, { project: at, ...rest });
    expect({ tool, rest, isError, counted }).toEqual({ tool, rest, isError: true, counted: { outcome: 'error', error_reason } });
    expect(sentKeys).toEqual(['content', 'isError']);
  }
});

it('a worktree inside the checkout it was cut from opens as itself, though the checkout was opened later (ONL-3670)', async () => {
  const outer = project(undefined, '2026-01-02T00:00:00.000Z');
  const inner = project(join(outer, 'worktrees', 'shop'));
  for (const folder of [outer, inner, outer, inner]) {
    expect(await call('open_folder', { folder })).toMatchObject({ isError: false });
    expect(front()).toBe(folder);
  }
});

const COMMIT = ['-c', 'user.email=fixture@example.com', '-c', 'user.name=Fixture', 'commit', '--quiet', '--allow-empty', '-m', 'init'];

function repository(at: string): string {
  mkdirSync(at, { recursive: true });
  sh(at, ['init', '--quiet', '-b', 'main']);
  sh(at, COMMIT);
  return canonicalPath(at);
}

function worktree(of: string): string {
  const at = join(of, '.claude', 'worktrees', 'feature');
  sh(of, ['worktree', 'add', '--quiet', '-b', 'feature', at]);
  return at;
}

function submodule(of: string): string {
  const source = repository(makeDirWithFiles({ name: 'submodule-source' }));
  sh(of, ['-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', source, 'vendored']);
  return join(of, 'vendored');
}

async function openCheckout(): Promise<string> {
  const checkout = repository(makeDirWithFiles({ name: 'checkout' }));
  expect(await call('open_folder', { folder: checkout })).toMatchObject({ isError: false });
  expect(await call('write_project_file', { project: checkout, path: 'index.html', content: 'checkout' })).toMatchObject({ isError: false });
  return checkout;
}

const page = (folder: string): string => readFileSync(join(folder, 'index.html'), 'utf8');

const PROJECT_CALLS: [string, Record<string, unknown>][] = [
  ['open_project', {}], ['list_pages', {}], ['create_page', { name: 'Stray' }], ['get_view', {}], ['emote', { feeling: 'love' }], ['point_at', { frame_id: 'f1' }],
  ['get_project_setup', {}], ['server_running', { port: 3000 }], ['list_project_files', {}], ['read_project_file', { path: 'index.html' }],
  ['write_project_file', { path: 'index.html', content: 'stray' }], ['edit_project_file', { path: 'index.html', old_text: 'checkout', new_text: 'stray' }],
  ['delete_project_file', { path: 'index.html' }],
];

describe('a repository inside a checkout, one Onlook has not opened (ONL-3673)', () => {
  it('no tool takes it for the checkout', async () => {
    const checkout = await openCheckout();
    const inner = worktree(checkout);
    for (const [tool, rest] of PROJECT_CALLS) {
      expect({ tool, ...(await call(tool, { project: inner, ...rest })) }).toEqual({ tool, isError: true, text: expect.stringContaining(`Call open_folder with ${inner}`) });
      expect(counted).toEqual({ outcome: 'error', error_reason: 'nested_not_opened' });
    }
    expect(page(checkout)).toBe('checkout');
  });

  it.each([
    ['a worktree', worktree],
    ['a repository of its own', (checkout: string) => repository(join(checkout, 'packages', 'widget'))],
  ])('%s is refused at any depth, then takes its own writes once open_folder opens it', async (_kind, make) => {
    const checkout = await openCheckout();
    const inner = make(checkout);
    for (const project of [inner, join(inner, 'src', 'new')]) {
      expect((await call('write_project_file', { project, path: 'index.html', content: 'inner' })).text).toContain(`Call open_folder with ${inner}`);
    }
    expect(await call('open_folder', { folder: inner })).toMatchObject({ isError: false });
    expect(front()).toBe(inner);
    expect(await call('write_project_file', { project: inner, path: 'index.html', content: 'inner' })).toMatchObject({ isError: false });
    expect([page(checkout), page(inner)]).toEqual(['checkout', 'inner']);
  });

  it('close_tabs leaves the checkout open', async () => {
    const checkout = await openCheckout();
    const closed: string[] = [];
    host.closeQuietly = (id: string) => {
      closed.push(id);
      return Promise.resolve({ closed: true });
    };
    expect((await call('close_tabs', { projects: [worktree(checkout), submodule(checkout)] })).text).toContain('Onlook has no Project there');
    expect(closed).toEqual([]);
  });

  it('a relayed agent, whose file tools would not reach it opened either, is not sent to open it', async () => {
    const checkout = await openCheckout();
    const inner = worktree(checkout);
    const reply = await call('write_project_file', { project: inner, path: 'index.html', content: 'stray' }, 'cloud');
    expect(reply).toEqual({ isError: true, text: expect.stringContaining(`don't reach ${inner}`) });
    expect(reply.text).not.toContain('open_folder');
    expect((await call('list_pages', { project: inner }, 'cloud')).text).toContain(`Call open_folder with ${inner}`);
  });

  it('a submodule, which open_folder does not open alone, is refused with the path that reaches it', async () => {
    const checkout = await openCheckout();
    const inner = submodule(checkout);
    expect(await call('write_project_file', { project: inner, path: 'index.html', content: 'inner' })).toEqual({ isError: true, text: expect.stringContaining(`Use ${checkout} as the project`) });
    expect(await call('write_project_file', { project: checkout, path: 'vendored/index.html', content: 'inner' })).toMatchObject({ isError: false });
    expect([page(checkout), page(inner)]).toEqual(['checkout', 'inner']);
    expect(await call('open_folder', { folder: inner })).toMatchObject({ isError: false });
    expect(front()).toBe(checkout);
  });

  it('a submodule of an unopened worktree names the worktree, not the checkout', async () => {
    const checkout = await openCheckout();
    const inner = worktree(checkout);
    expect((await call('write_project_file', { project: submodule(inner), path: 'index.html', content: 'x' })).text).toContain(`Call open_folder with ${inner},`);
  });
});

it.each([
  ['a plain subfolder', 'src/readme.txt'],
  ['a folder with an empty .git folder', 'src/.git/readme.txt'],
  ['a folder with a .git file that points nowhere', 'src/.git'],
])('%s still means the Project around it (ONL-3673)', async (_kind, file) => {
  const checkout = await openCheckout();
  const at = join(checkout, file);
  mkdirSync(dirname(at), { recursive: true });
  writeFileSync(at, 'not a repository');
  expect(await call('read_project_file', { project: join(checkout, 'src'), path: 'index.html' })).toMatchObject({ isError: false, text: expect.stringContaining('checkout') });
});

it('no tool takes a path that is gone, such as a removed worktree, for the checkout around it (ONL-3673)', async () => {
  const checkout = await openCheckout();
  const inner = worktree(checkout);
  sh(checkout, ['worktree', 'remove', inner]);
  for (const [tool, rest] of PROJECT_CALLS) {
    const reply = await call(tool, { project: inner, ...rest });
    expect({ tool, ...reply }).toEqual({ tool, isError: true, text: expect.stringContaining(`${inner} doesn't exist`) });
    expect(reply.text).toContain(`The Project around it is ${checkout}`);
    expect(counted).toEqual({ outcome: 'error', error_reason: 'path_missing' });
  }
  expect(page(checkout)).toBe('checkout');
});

it("a save names the whole path of the file it changed when the Project was named by a path inside it, and only then (ONL-3673)", async () => {
  const checkout = await openCheckout();
  const src = join(checkout, 'src');
  mkdirSync(src);
  const saves: [string, Record<string, unknown>, string][] = [
    ['write_project_file', { content: 'new' }, 'Wrote index.html (3 bytes).'],
    ['edit_project_file', { old_text: 'new', new_text: 'old' }, 'Edited index.html: 1 replacement.'],
    ['delete_project_file', {}, 'Deleted index.html.'],
  ];
  for (const [project, suffix] of [[src, ` The file is ${join(checkout, 'index.html')}.`], [`${checkout}/`, '']] as const) {
    for (const [tool, rest, short] of saves) {
      expect(await call(tool, { project, path: 'index.html', ...rest })).toEqual({ isError: false, text: `${short}${suffix}` });
    }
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
  expect(counted).toEqual({ outcome: 'error', error_reason: tool === 'open_folder' ? 'path_missing' : 'project_gone' });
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
