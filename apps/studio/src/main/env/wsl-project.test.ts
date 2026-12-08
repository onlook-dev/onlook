import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'bun:test';
import { canonicalPath, setCanonicalPathMapper } from '../lib/canonical-path.js';
import { t } from '@studio/i18n';
import { runCli } from './cli.js';
import { ensureWslEnvironment } from './wsl-env.js';
import { runGit, worktreeGitConfig } from './git.js';
import { systemExecutable } from './platform.js';
import { canonicalWslPath, wslProject } from './wsl.js';
import { listWslDistributions } from './wsl-distros.js';
import { pickProjectFolder } from '../frames/folder-picker.js';
import { createWorkspaceFromPlan, planWorkspace } from '../workspace/index.js';
import { importWorktreeAt } from '../workspace/import.js';
import { forgetProject, knownProject, listWorkspaces, projectAt, registeredProject, registeredProjectKey, rememberProject, resetWorkspaceCache } from '../workspace/store.js';

const distro = process.env['WSL_TEST_DISTRO'];

test('invalid or disabled WSL paths are refused before touching native Git', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const flags = process.env['STUDIO_FLAGS'];
  try {
    Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' });
    setCanonicalPathMapper(canonicalWslPath);
    for (const [flag, path] of [
      ['-wsl-projects', '\\\\wsl$\\Ubuntu\\project'],
      ['wsl-projects', '\\\\wsl$\\..\\project'],
      ['wsl-projects', '\\\\wsl.localhost'],
    ] as const) {
      process.env['STUDIO_FLAGS'] = flag;
      assert.doesNotThrow(() => canonicalPath(path));
      const detail = t('machine.wsl.unavailable.body');
      assert.deepEqual(await planWorkspace(path), { kind: 'refused', reason: 'runtime-unavailable', detail });
      assert.deepEqual(await importWorktreeAt(path, 'picked', { capture: () => {}, changed: () => { assert.fail('unexpected registry change'); } }), { ok: false, reason: 'runtime-unavailable', detail });
    }
  } finally {
    setCanonicalPathMapper(() => undefined);
    Object.defineProperty(process, 'platform', descriptor);
    if (flags === undefined) delete process.env['STUDIO_FLAGS']; else process.env['STUDIO_FLAGS'] = flags;
  }
});

test.skipIf(process.platform === 'win32')('persisted WSL identities remain stable across aliases and the runtime kill switch', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const flags = process.env['STUDIO_FLAGS'];
  const previousRoot = process.env['STUDIO_WORKSPACE_ROOT'];
  const registry = await mkdtemp(join(tmpdir(), 'onlook-wsl-registry-'));
  const workspacePath = '\\\\wsl.localhost\\ubuntu\\home\\me\\Project';
  const alias = '\\\\wsl$\\Ubuntu\\home\\me\\Project\\';
  try {
    Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' });
    process.env['STUDIO_FLAGS'] = 'wsl-projects';
    process.env['STUDIO_WORKSPACE_ROOT'] = registry;
    setCanonicalPathMapper(canonicalWslPath);
    resetWorkspaceCache();
    rememberProject({ workspacePath, workspaceName: 'Project', branchName: 'fixture/project', baseBranch: 'main', sourceRepoName: 'source', sourcePath: workspacePath, sourceRepoRoot: workspacePath, repoIdentity: 'fixture/project', copiedEnvFiles: [] });
    resetWorkspaceCache();
    assert.equal(registeredProjectKey(alias), workspacePath);
    assert.equal(knownProject(alias)?.workspacePath, workspacePath);
    assert.equal(knownProject('\\\\wsl$\\..\\project'), undefined);
    assert.equal(listWorkspaces().flatMap(group => group.projects)[0]?.runtime, 'wsl');
    process.env['STUDIO_FLAGS'] = '-wsl-projects';
    assert.equal(registeredProjectKey(alias), workspacePath);
    assert.equal(registeredProject(alias)?.workspacePath, workspacePath);
    assert.equal(knownProject(alias), undefined);
    assert.deepEqual(projectAt(alias), { ok: false, reason: 'workspace-missing' });
    process.env['STUDIO_FLAGS'] = 'wsl-projects';
    assert.equal(knownProject(alias)?.workspacePath, workspacePath);
  } finally {
    setCanonicalPathMapper(() => undefined);
    Object.defineProperty(process, 'platform', descriptor);
    if (flags === undefined) delete process.env['STUDIO_FLAGS']; else process.env['STUDIO_FLAGS'] = flags;
    if (previousRoot === undefined) delete process.env['STUDIO_WORKSPACE_ROOT']; else process.env['STUDIO_WORKSPACE_ROOT'] = previousRoot;
    resetWorkspaceCache();
    await rm(registry, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== 'win32' || !distro)('WSL repository creation and linked worktree import survive registry reload', async () => {
  const flags = process.env['STUDIO_FLAGS'];
  const previousRoot = process.env['STUDIO_WORKSPACE_ROOT'];
  const registry = await mkdtemp(join(tmpdir(), 'onlook-wsl-registry-'));
  let root: string | undefined;
  try {
    const installed = await listWslDistributions();
    const selected = installed.find(name => name.toLowerCase() === distro!.toLowerCase());
    assert.ok(selected, 'configured distro must be discoverable');
    const linuxRoot = execFileSync(systemExecutable('wsl.exe'), ['-d', selected, '--exec', '/usr/bin/mktemp', '-d', '/tmp/onlook-wsl-project-XXXXXX'], { encoding: 'utf8', timeout: 15_000 }).trim();
    // Never recursively remove a share root or a directory not minted by mktemp.
    assert.match(linuxRoot, /^\/tmp\/onlook-wsl-project-[A-Za-z0-9]{6}$/);
    root = `\\\\wsl.localhost\\${selected}${linuxRoot.replaceAll('/', '\\')}`;
    const source = join(root, 'Project With Spaces');
    process.env['STUDIO_FLAGS'] = 'wsl-projects';
    process.env['STUDIO_WORKSPACE_ROOT'] = registry;
    setCanonicalPathMapper(canonicalWslPath);
    resetWorkspaceCache();
    await ensureWslEnvironment(root);
    const mkdir = await runCli('mkdir', root, ['--', wslProject(source)!.linuxPath], { timeoutMs: 15_000 });
    assert.ok(mkdir.ok, mkdir.err);
    const git = async (cwd: string, args: string[]) => {
      const result = await runGit(cwd, args, { config: worktreeGitConfig(cwd), timeoutMs: 15_000 });
      assert.ok(result.ok, result.err);
    };
    await git(source, ['init', '-b', 'main']);
    await writeFile(join(source, 'index.js'), '// seed');
    await git(source, ['add', '.']);
    await git(source, ['-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'initial']);
    const pick = async (path: string) => {
      const result = await pickProjectFolder({ title: 'Choose', buttonLabel: 'Open', location: 'wsl' }, {
        platform: 'win32', wslEnabled: true,
        distributions: async () => [selected],
        message: async options => {
          assert.notEqual(options.type, 'warning', options.detail);
          return { response: 0, checkboxChecked: false };
        },
        open: async options => {
          assert.ok(options.defaultPath?.toLowerCase().includes(distro!.toLowerCase()));
          return { canceled: false, filePaths: [path] };
        },
      });
      assert.equal(result.folder?.runtime, 'wsl');
      assert.ok(result.folder);
      return result.folder.path;
    };
    const plan = await planWorkspace(await pick(source.replace('wsl.localhost', 'wsl$')));
    assert.equal(plan.kind, 'ready', JSON.stringify(plan));
    if (plan.kind !== 'ready') return;
    const created = await createWorkspaceFromPlan(plan);
    assert.equal(created.ok, true, JSON.stringify(created));
    if (!created.ok) return;
    const workspace = created.workspace;
    rememberProject(workspace);
    resetWorkspaceCache();
    const alias = workspace.workspacePath.replace('wsl.localhost', 'wsl$');
    assert.equal(projectAt(alias).ok, true);
    assert.equal(knownProject(alias)?.workspacePath, workspace.workspacePath);
    assert.equal(await readFile(join(alias, 'index.js'), 'utf8'), '// seed');
    forgetProject(alias);
    const imported = await importWorktreeAt(await pick(alias), 'picked', { capture: () => {}, changed: () => {} });
    assert.equal(imported.ok, true, JSON.stringify(imported));
    resetWorkspaceCache();
    assert.equal(projectAt(workspace.workspacePath).ok, true);
    assert.equal(knownProject(alias)?.branchName, workspace.branchName);
    const projects = listWorkspaces().flatMap((item) => item.projects);
    assert.equal(projects.length, 1);
    assert.equal(projects[0]?.runtime, 'wsl');
    process.env['STUDIO_FLAGS'] = '-wsl-projects';
    assert.equal(registeredProject(alias)?.workspacePath, workspace.workspacePath);
    assert.equal(knownProject(alias), undefined);
    assert.deepEqual(projectAt(alias), { ok: false, reason: 'workspace-missing' });
  } finally {
    setCanonicalPathMapper(() => undefined);
    if (flags === undefined) delete process.env['STUDIO_FLAGS']; else process.env['STUDIO_FLAGS'] = flags;
    if (previousRoot === undefined) delete process.env['STUDIO_WORKSPACE_ROOT']; else process.env['STUDIO_WORKSPACE_ROOT'] = previousRoot;
    resetWorkspaceCache();
    try {
      if (root !== undefined) await rm(root, { recursive: true, force: true });
    } finally {
      await rm(registry, { recursive: true, force: true });
    }
  }
}, 90_000);
