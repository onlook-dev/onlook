import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { cleanupTempFixtures, makeDirWithFiles, makeStateRoot, makeWorkspaceRoot, restoreWorkspaceRoot } from '@studio/fixtures';
import { canonicalPath } from '../lib/canonical-path.js';
import { resolveWorkspaceTelemetryProperties, setCrashContextRecorder } from '../telemetry/index.js';
import { renameProjectByUser } from '../workspace/rename.js';
import { blankWithoutHistory, claimBlankBucket } from '../workspace/blank.js';
import { knownProject, rememberProject, resetWorkspaceCache, workspaceRoot } from '../workspace/store.js';
import { macFor, type ClientKind, type Via } from './clients.js';
import { guideText, primerFor } from './primer.js';
import { NOT_IN_PLACE } from './run-tools.js';
import { setupGuide } from './setup-guide.js';
import { noteServerStart, noteServerStop } from '../server/user-stop.js';
import { blankProjectDeps, callEnd, frameHintFacts, registerTools, tabLimitText } from './tools.js';
import { primeFlags, resetFlagsForTesting } from '../flags/index.js';

type Listed = { name: string; description?: string; inputSchema: { properties?: Record<string, unknown>; required?: string[] }; annotations?: { destructiveHint?: boolean; readOnlyHint?: boolean } };

async function listed(kind: ClientKind, via: Via | undefined): Promise<Listed[]> {
  const server = new McpServer({ name: 'onlook', version: '0' });
  registerTools(server, kind, { called: () => undefined }, 'claude-code', 'outside-agent', via as Via);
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

const RUN_TOOLS = ['get_project_setup', 'run_project_setup', 'save_project_setup', 'server_running'];
const runToolsIn = (tools: Listed[]): string[] => tools.map((tool) => tool.name).filter((name) => RUN_TOOLS.includes(name)).sort();

it('advertises Sample reads only to an explicit local MCP connection', async () => {
  expect((await listed('codex', 'local')).find(({ name }) => name === 'read_sample')).toMatchObject({
    inputSchema: { required: ['project', 'sampleId'] },
    annotations: { readOnlyHint: true, destructiveHint: false },
  });
  expect((await listed('codex', 'cloud')).some(({ name }) => name === 'read_sample')).toBe(false);
  expect((await listed('codex', undefined)).some(({ name }) => name === 'read_sample')).toBe(false);
});

describe('the run tools', () => {
  it('are listed to an agent on this Mac, each taking a project', async () => {
    const tools = await listed('claude-code', 'local');
    expect(runToolsIn(tools)).toEqual(RUN_TOOLS);
    for (const name of RUN_TOOLS) expect(tools.find((tool) => tool.name === name)?.inputSchema.required).toContain('project');
  });

  it('are listed to no relayed agent, and to none whose call does not say it is local, as the hosted catalog reads them', async () => {
    expect(runToolsIn(await listed('claude-code', 'cloud'))).toEqual([]);
    expect(runToolsIn(await listed('claude-code', undefined))).toEqual([]);
  });

  it("are not listed to Claude Desktop's chat, which has no shell on this Mac", async () => {
    expect(runToolsIn(await listed('claude-desktop', 'local'))).toEqual([]);
    expect(runToolsIn(await listed('claude-desktop-folder', 'local'))).toEqual(RUN_TOOLS);
  });

  it('mark saving and running a setup destructive, and reading it read-only', async () => {
    const tools = await listed('codex', 'local');
    const hints = (name: string) => tools.find((tool) => tool.name === name)?.annotations;
    expect(hints('save_project_setup')?.destructiveHint).toBe(true);
    expect(hints('run_project_setup')?.destructiveHint).toBe(true);
    expect(hints('get_project_setup')?.readOnlyHint).toBe(true);
    expect(hints('server_running')?.readOnlyHint).toBe(true);
  });

  it('describe every argument, and name no tool the agent is not offered', async () => {
    const tools = await listed('claude-code', 'local');
    const names = new Set(tools.map((tool) => tool.name));
    for (const name of RUN_TOOLS) {
      const tool = tools.find((candidate) => candidate.name === name)!;
      const properties = (tool.inputSchema.properties ?? {}) as Record<string, { description?: string }>;
      expect({ name, undescribed: Object.keys(properties).filter((arg) => properties[arg]?.description === undefined) }).toEqual({ name, undescribed: [] });
      const named = (tool.description ?? '').match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? [];
      expect({ name, unoffered: named.filter((word) => word.endsWith('_setup') || word === 'server_running').filter((word) => !names.has(word)) }).toEqual({ name, unoffered: [] });
    }
  });
});

describe('the tools an outside agent lists', () => {
  it('offers resize_frame by name, taking a Frame and its new size (ONL-3463)', async () => {
    const resize = (await listed('claude-code', 'local')).find((tool) => tool.name === 'resize_frame');
    expect(resize?.description).toContain('move_frame');
    expect(Object.keys(resize?.inputSchema.properties ?? {}).sort()).toEqual(['frame_id', 'height', 'project', 'width']);
  });

  it('offers rename_project, taking a Project and its new name (ONL-3529)', async () => {
    const rename = (await listed('claude-code', 'local')).find((tool) => tool.name === 'rename_project');
    expect(rename?.annotations?.destructiveHint).toBe(false);
    expect(Object.keys(rename?.inputSchema.properties ?? {}).sort()).toEqual(['name', 'project']);
  });

  it('offers delete_project_file, marked destructive (ONL-3463)', async () => {
    const remove = (await listed('claude-code', 'local')).find((tool) => tool.name === 'delete_project_file');
    expect(remove?.annotations?.destructiveHint).toBe(true);
    expect(Object.keys(remove?.inputSchema.properties ?? {}).sort()).toEqual(['path', 'project']);
  });
});

describe('send_feedback (ONL-3737)', () => {
  const withFlag = (on: boolean) => {
    resetFlagsForTesting();
    primeFlags((key) => (key === 'agent-feedback' ? on : undefined));
  };
  afterAll(resetFlagsForTesting);

  it('is listed to an agent on this computer with the flag on, takes no Project, and says it reaches outside', async () => {
    withFlag(true);
    const feedback = (await listed('codex', 'local')).find((tool) => tool.name === 'send_feedback');
    expect(Object.keys(feedback?.inputSchema.properties ?? {}).sort()).toEqual(['about_tool', 'lane', 'message']);
    expect(feedback?.inputSchema.required?.sort()).toEqual(['lane', 'message']);
    expect((feedback?.annotations as { openWorldHint?: boolean } | undefined)?.openWorldHint).toBe(true);
  });

  it('is listed to no relayed agent and not in the hosted catalog', async () => {
    withFlag(true);
    for (const via of ['cloud', undefined] as const) {
      expect((await listed('claude-code', via as Via)).some((tool) => tool.name === 'send_feedback')).toBe(false);
    }
  });

  it('is listed to nobody with the flag off', async () => {
    withFlag(false);
    expect((await listed('claude-code', 'local')).some((tool) => tool.name === 'send_feedback')).toBe(false);
  });
});

describe('on Windows', () => {
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  beforeAll(() => Object.defineProperty(process, 'platform', { ...realPlatform, value: 'win32' }));
  afterAll(() => Object.defineProperty(process, 'platform', realPlatform));

  it('the setup guide, the primer, the guide and the tool descriptions never say Mac, and the primer still fits (ONL-3636)', async () => {
    expect(setupGuide({ url: 'http://127.0.0.1:47820/mcp', connectionFile: '/example/mcp.json' })).not.toMatch(/\bMac\b/);
    for (const kind of ['claude-code', 'codex', 'claude-desktop', 'claude-desktop-folder', 'gemini', 'other'] as const) {
      expect({ kind, fits: primerFor(kind).length <= 4_096 }).toEqual({ kind, fits: true });
      for (const via of ['local', 'cloud'] as const) {
        expect(guideText(kind, via, '/Projects')).not.toMatch(/\bMac\b/);
        expect(JSON.stringify(await listed(kind, via))).not.toMatch(/\bMac\b/);
      }
    }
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
    expect(relayed).toContain(macFor('cloud'));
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
    expect(await said('cloud', 'create_project', { name: 'Page', files })).toContain(macFor('cloud'));
    expect(await said('local', 'create_project', { name: 'Page', files })).toContain(macFor('local'));
  });

  it('a file tool refused in a Project assumes nothing about what its own tools reach', async () => {
    const project = unservedBlankProject();
    const relayed = await said('cloud', 'write_project_file', { project, path: 'index.html', content: 'x' });
    expect(relayed).toContain('If your own tools reach');
    expect(relayed).not.toContain('this Mac');
  });
});

async function call(kind: ClientKind, via: Via, tool: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> {
  const server = new McpServer({ name: 'onlook', version: '0' });
  registerTools(server, kind, { called: () => undefined }, 'claude-code', `${kind}.test`, via);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientSide);
  try {
    const result = (await client.callTool({ name: tool, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    return { text: result.content.map((part) => part.text).join('\n'), isError: result.isError === true };
  } finally {
    await client.close();
    await server.close();
  }
}

describe("a person's checkout and Onlook's Projects of it", () => {
  const enteringStateRoot = process.env['STUDIO_STATE_ROOT'];
  let checkout = '';
  let copy = '';
  let outside = '';

  function seed(): void {
    process.env['STUDIO_WORKSPACE_ROOT'] = makeWorkspaceRoot({ name: 'mcp-tools-where' });
    process.env['STUDIO_STATE_ROOT'] = makeStateRoot({ name: 'mcp-tools-where-state' });
    resetWorkspaceCache();
    checkout = makeDirWithFiles({ name: 'mcp-tools-checkout' });
    copy = join(workspaceRoot(), 'github.com-a-site', 'site-a1');
    outside = makeDirWithFiles({ name: 'mcp-tools-outside' });
    mkdirSync(copy, { recursive: true });
    const record = { workspaceName: 'site', baseBranch: 'main', sourceRepoName: 'site', sourcePath: checkout, sourceRepoRoot: checkout, repoIdentity: 'github.com/a/site', copiedEnvFiles: [] };
    rememberProject({ ...record, workspacePath: checkout, branchName: 'main', placement: 'in-place' });
    rememberProject({ ...record, workspacePath: copy, workspaceName: 'site-a1', branchName: 'onlook/site', origin: 'imported' });
    rememberProject({ ...record, workspacePath: outside, workspaceName: 'feature', branchName: 'feature' });
  }

  afterAll(() => {
    restoreWorkspaceRoot();
    if (enteringStateRoot === undefined) delete process.env['STUDIO_STATE_ROOT'];
    else process.env['STUDIO_STATE_ROOT'] = enteringStateRoot;
    cleanupTempFixtures();
  });

  it('refuses to save or run a setup in a folder shown in place', async () => {
    seed();
    const definition = { prepare: '', install: { script: '', inputs: [], outputs: [] }, servers: [{ id: 'web', cwd: '.', start: 'npm run dev', port: 3000 }] };
    expect(await call('codex', 'local', 'save_project_setup', { project: checkout, definition, expectedRevision: null })).toEqual({ text: NOT_IN_PLACE, isError: true });
    expect(await call('codex', 'local', 'run_project_setup', { project: checkout, action: 'start' })).toEqual({ text: NOT_IN_PLACE, isError: true });
  });

  it("lists each Project's kind, and the folder a copy or a worktree came from only to an agent on this Mac", async () => {
    seed();
    type Row = { project: string; kind?: string; copyOf?: string; worktreeOf?: string };
    const rows = async (via: Via): Promise<Row[]> => (JSON.parse((await call('claude-code', via, 'list_projects')).text) as { projects: Row[] }[]).flatMap((workspace) => workspace.projects);
    const local = await rows('local');
    const row = (path: string, from: Row[]) => from.find((candidate) => canonicalPath(candidate.project) === canonicalPath(path));
    expect(row(checkout, local)).toMatchObject({ kind: 'in-place' });
    expect(row(copy, local)).toMatchObject({ kind: 'copy', copyOf: canonicalPath(checkout) });
    expect(row(outside, local)).toMatchObject({ kind: 'worktree', worktreeOf: canonicalPath(checkout) });
    const relayed = await rows('cloud');
    expect(row(copy, relayed)?.kind).toBe('copy');
    expect(relayed.filter((candidate) => candidate.copyOf !== undefined || candidate.worktreeOf !== undefined)).toEqual([]);
  });

  it("reaches the files of every Project it holds for an agent on this Mac, and none of them for a relayed agent", async () => {
    seed();
    type Row = { project: string; fileTools: boolean };
    const reached = async (via: Via): Promise<boolean[]> => {
      const rows = (JSON.parse((await call('claude-code', via, 'list_projects')).text) as { projects: Row[] }[]).flatMap((workspace) => workspace.projects);
      return [checkout, copy, outside].map((path) => rows.find((candidate) => canonicalPath(candidate.project) === canonicalPath(path))?.fileTools ?? false);
    };
    expect({ local: await reached('local'), cloud: await reached('cloud') }).toEqual({ local: [true, true, true], cloud: [false, false, false] });
    for (const project of [checkout, copy, outside]) {
      expect(await call('claude-code', 'local', 'write_project_file', { project, path: 'src/app/page.tsx', content: 'export default 1;' })).toMatchObject({ isError: false });
      expect(await call('claude-code', 'local', 'edit_project_file', { project, path: 'src/app/page.tsx', old_text: '1', new_text: '2' })).toMatchObject({ isError: false });
      expect(readFileSync(join(project, 'src', 'app', 'page.tsx'), 'utf8')).toBe('export default 2;');
      writeFileSync(join(project, 'index.html'), '<h1>hi</h1>');
      const relayed = await call('claude-code', 'cloud', 'read_project_file', { project, path: 'index.html' });
      expect(relayed).toMatchObject({ isError: true, text: expect.stringContaining("Onlook's file tools don't reach") });
    }
    writeFileSync(join(copy, '.git'), 'gitdir: /repo/.git/worktrees/site-a1');
    expect(await call('claude-code', 'local', 'read_project_file', { project: copy, path: '.git' })).toMatchObject({ isError: true, text: expect.stringContaining('git repository') });
    expect(await call('claude-code', 'local', 'write_project_file', { project: copy, path: '.git', content: 'gitdir: /planted' })).toMatchObject({ isError: true });
    expect(readFileSync(join(copy, '.git'), 'utf8')).toBe('gitdir: /repo/.git/worktrees/site-a1');
  });
});

describe('rename_project (ONL-3529)', () => {
  afterAll(() => {
    restoreWorkspaceRoot();
    cleanupTempFixtures();
  });

  function seed(name: string): string {
    process.env['STUDIO_WORKSPACE_ROOT'] = makeWorkspaceRoot({ name: `mcp-rename-${name}` });
    resetWorkspaceCache();
    const worktree = makeDirWithFiles({ name: `mcp-rename-project-${name}` });
    rememberProject({
      workspacePath: worktree,
      workspaceName: 'teal-skylark',
      branchName: 'fixture/teal-skylark',
      baseBranch: 'main',
      sourceRepoName: 'app',
      sourcePath: '/somewhere/app',
      sourceRepoRoot: '/somewhere/app',
      repoIdentity: `fixture/mcp-rename-${name}`,
      copiedEnvFiles: [],
    });
    return worktree;
  }

  function renamedEvents(run: () => Promise<unknown> | unknown): Promise<unknown[]> {
    const captured: { event: string; properties: unknown }[] = [];
    setCrashContextRecorder((event, properties) => captured.push({ event, properties }));
    return Promise.resolve()
      .then(run)
      .finally(() => setCrashContextRecorder(undefined))
      .then(() => captured.filter((entry) => entry.event === 'project_renamed').map((entry) => entry.properties));
  }

  it("renames as the person does, and reports the rename as the agent app's", async () => {
    const worktree = seed('agent');
    const events = await renamedEvents(async () => {
      expect(await call('codex', 'local', 'rename_project', { project: worktree, name: 'Pricing Page' })).toMatchObject({ isError: false });
      expect(await call('codex', 'local', 'rename_project', { project: join(worktree, 'gone'), name: 'Elsewhere' })).toMatchObject({ isError: true, text: expect.stringContaining("doesn't exist") });
    });

    expect(knownProject(worktree)).toMatchObject({ displayName: 'Pricing Page', displayNameSource: 'user', branchName: 'fixture/teal-skylark' });
    expect(events).toStrictEqual([{ ...resolveWorkspaceTelemetryProperties(worktree), by: 'outside-agent', client_kind: 'codex', via: 'local' }]);
  });

  it("reports the person's own rename with no agent app on it", async () => {
    const worktree = seed('person');
    const events = await renamedEvents(() => {
      expect(renameProjectByUser(worktree, 'Pricing Page')).toBe(true);
      expect(renameProjectByUser(join(worktree, 'no-record'), 'Elsewhere')).toBe(false);
    });
    expect(events).toStrictEqual([{ ...resolveWorkspaceTelemetryProperties(worktree), by: 'user' }]);
  });
});

describe('what a call counts as (ONL-3689)', () => {
  it('a reply at the tab limit is no error to the agent, and still counts as tab_limit', () => {
    expect(callEnd({ errorReason: 'tab_limit' })).toEqual({ outcome: 'error', error_reason: 'tab_limit' });
    expect(callEnd({})).toEqual({ outcome: 'ok' });
  });
});

describe('the words at the tab limit (ONL-3689)', () => {
  const tab = (n: number) => ({ name: `Site ${String(n)}`, project: `/srv/site-${String(n)}`, front: n === 0 });

  it('lists the open tabs, and counts the rest as still opening when fewer than the limit have a path', () => {
    const words = tabLimitText([0, 1, 2, 3, 4, 5, 6].map(tab));
    expect(words).toContain('- Site 0: /srv/site-0 (front)');
    expect(words).toContain('2 more are still opening.');

  });

  it('says nothing is still opening when every tab is listed', () => {
    expect(tabLimitText([0, 1, 2, 3, 4, 5, 6, 7, 8].map(tab))).not.toContain('still opening');
  });
});

it('counts a blank Project Onlook serves as starter-served for the Frame hint, and a copy of a repository as not (ONL-3535)', () => {
  const blank = unservedBlankProject();
  expect(frameHintFacts(blank, true)).toMatchObject({ runTools: true, starterServed: true });
  const copy = join(workspaceRoot(), 'github.com-a-hint', 'hint-a1');
  mkdirSync(copy, { recursive: true });
  rememberProject({ workspacePath: copy, workspaceName: 'hint-a1', branchName: 'onlook/hint', baseBranch: 'main', sourceRepoName: 'hint', sourcePath: copy, sourceRepoRoot: copy, repoIdentity: 'github.com/a/hint', copiedEnvFiles: [], origin: 'imported' });
  expect(frameHintFacts(copy, false)).toMatchObject({ runTools: false, starterServed: false });
  restoreWorkspaceRoot();
});

it("reads the person's Stop for open_project's reply (ONL-3682)", () => {
  const project = '/projects/stopped-by-person';
  expect(blankProjectDeps.stopped(project)).toBe(false);
  noteServerStop(project);
  try {
    expect(blankProjectDeps.stopped(project)).toBe(true);
  } finally {
    noteServerStart(project);
  }
});
