import { strict as assert } from 'node:assert';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, test } from 'node:test';
import { isolateProjectStdio } from '../agent-host/project-connector-process.js';
import { canonicalPath, setCanonicalPathMapper, workspaceHash } from '../lib/canonical-path.js';
import { startChild } from './child.js';
import { runGit, USER_GIT_CONFIG } from './git.js';
import { refreshUserEnv } from './shell-env.js';
import { checkWslTools } from './wsl-tools.js';
import { expandWindowsVariables, parseRegistryPath, readRegistryPathOutput } from './windows-path.js';
import { rememberWslEnvironment, WSL_EXEC_SCRIPT, wslEnvironment, wslLaunch, wslProject, wslStop, wslWorktreePath } from './wsl.js';

const folder = '\\\\wsl$\\Ubuntu-24.04\\projects\\example\\my project';
const project = wslProject(folder, 'win32', true)!;
const flags = process.env['STUDIO_FLAGS'];

afterEach(() => {
  setCanonicalPathMapper(() => undefined);
  rememberWslEnvironment(project.distro, undefined);
  if (flags === undefined) delete process.env['STUDIO_FLAGS'];
  else process.env['STUDIO_FLAGS'] = flags;
});

test('WSL routing is opt-in and leaves ordinary Windows projects on the host', () => {
  delete process.env['STUDIO_FLAGS'];
  assert.equal(wslProject(folder, 'win32'), undefined);
  process.env['STUDIO_FLAGS'] = '-wsl-projects';
  assert.equal(wslProject(folder, 'win32'), undefined);
  process.env['STUDIO_FLAGS'] = 'wsl-projects';
  assert.deepEqual(wslProject(folder, 'win32'), project);
  for (const path of ['C:\\projects\\example', '\\\\server\\share\\example']) {
    assert.equal(wslProject(path, 'win32'), undefined);
  }
  assert.equal(wslProject(folder, 'darwin'), undefined);
  assert.equal(wslProject(folder, 'linux'), undefined);
});

test('both WSL prefixes share a project identity and a distro-local worktree', () => {
  process.env['STUDIO_FLAGS'] = 'wsl-projects';
  setCanonicalPathMapper((path) => wslProject(path, 'win32')?.hostPath);
  const alias = folder.replace('wsl$', 'wsl.localhost');
  assert.equal(canonicalPath(folder), canonicalPath(alias));
  assert.equal(workspaceHash(folder), workspaceHash(alias));
  assert.equal(wslWorktreePath(project, 'example-bucket', 'worktree'), '\\\\wsl.localhost\\ubuntu-24.04\\projects\\example\\.onlook-worktrees\\example-bucket\\worktree');
});

test('WSL launch keeps shell-sensitive arguments literal and transfers environment outside argv', () => {
  const args = ['run', 'dev', '--', 'spaces & $() "quotes"'];
  const command = wslLaunch(project, 'npm', args, 'ready:');
  assert.deepEqual(command.args, ['-d', project.distro, '--cd', project.linuxPath, '--exec', '/usr/bin/setsid', '--wait', '--', '/bin/sh', '-c', WSL_EXEC_SCRIPT, 'onlook-wsl', 'ready:', 'npm', ...args]);
  rememberWslEnvironment(project.distro, { PATH: '/usr/bin', HOME: '/projects/example', TMPDIR: '/tmp' });
  const secret = 'example-token & $()';
  const env = wslEnvironment(project, { PATH: 'C:\\tools', HOME: 'C:\\profiles\\example', EXAMPLE_TOKEN: secret, PROJECT_PATH: folder, OMITTED: 'value' }, ['OMITTED']);
  assert.equal(env['PATH'], '/usr/bin');
  assert.equal(env['HOME'], '/projects/example');
  assert.equal(env['TMPDIR'], '/tmp');
  assert.equal(env['EXAMPLE_TOKEN'], secret);
  assert.equal(env['PROJECT_PATH'], project.linuxPath);
  assert.equal(env['OMITTED'], undefined);
  assert.ok(env['WSLENV']?.split(':').includes('EXAMPLE_TOKEN/u'));
  assert.ok(!command.args.some((arg) => arg.includes(secret)));
});

test('WSL stop signals only a validated Linux process group', () => {
  assert.deepEqual(wslStop(project, 2345, 'SIGTERM').args, ['-d', project.distro, '--cd', '/', '--exec', '/bin/kill', '-s', 'TERM', '--', '-2345']);
  for (const group of [0, 1, -123, NaN, 2.5]) assert.throws(() => wslStop(project, group, 'SIGKILL'));
});

test('WSL Git bypasses host tool selection and maps the returned repository root', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' });
    process.env['STUDIO_FLAGS'] = 'wsl-projects';
    const result = await runGit(folder, ['rev-parse', '--show-toplevel'], { config: USER_GIT_CONFIG, timeoutMs: 3_000 }, {
      userEnv: async () => { throw new Error('Host environment must not select WSL Git'); },
      gitExecutable: async () => { throw new Error('Host Git must not be probed'); },
      runCli: async (bin, cwd, args) => {
        assert.equal(bin, 'git');
        assert.equal(cwd, folder);
        assert.deepEqual(args, ['rev-parse', '--show-toplevel']);
        return { ok: true, out: project.linuxPath, err: '', timedOut: false, missing: false, exitCode: 0 };
      },
    });
    assert.equal(result.out, project.hostPath);
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }
});

test('missing distro tools identify the tools and distribution instead of falling back to host tools', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' });
    process.env['STUDIO_FLAGS'] = 'wsl-projects';
    await assert.rejects(checkWslTools(folder, ['git', 'node'], async (bin, cwd, args) => {
      assert.equal(cwd, folder);
      assert.deepEqual(args, ['--version']);
      return { ok: bin === 'node', out: '', err: '', timedOut: false, missing: bin !== 'node', exitCode: bin === 'node' ? 0 : 127 };
    }), (error: Error) => error.message.includes('git') && error.message.includes(project.distro) && !error.message.includes('git, node'));
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }
});

test('flag-off native launches preserve their cwd, arguments and built environment', async () => {
  process.env['STUDIO_FLAGS'] = '-wsl-projects';
  const args = ['literal & echo unexpected', '$(unexpected)'];
  const child = startChild(process.execPath, ['-e', 'process.stdout.write(JSON.stringify({cwd:process.cwd(),value:process.env.EXAMPLE_VALUE,args:process.argv.slice(1)}))', ...args], {
    cwd: process.cwd(), env: { EXAMPLE_VALUE: 'literal value', SystemRoot: process.env['SystemRoot'] }, stdio: ['ignore', 'pipe', 'pipe'],
  }, () => { throw new Error('Native launches must not use the WSL launcher'); });
  assert.deepEqual(JSON.parse(await output(child)), { cwd: process.cwd(), value: 'literal value', args });
});

test('native children retain literal arguments even if shell execution is requested', async () => {
  const args = ['literal & echo unexpected', '$(unexpected)'];
  const child = startChild(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', ...args], { env: { SystemRoot: process.env['SystemRoot'] }, shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.deepEqual(JSON.parse(await output(child)), args);
});

test('Windows project connectors run trusted command shims instead of planted project executables', { skip: process.platform !== 'win32' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'connector-command-'));
  const cwd = join(root, 'project');
  const trusted = join(root, 'trusted tools');
  mkdirSync(cwd);
  mkdirSync(trusted);
  const previousPath = process.env['PATH'];
  try {
    process.env['PATH'] = [cwd, trusted, dirname(process.execPath)].join(delimiter);
    await refreshUserEnv();
    for (const extension of ['cmd', 'bat']) {
      const name = `palette-${extension}`;
      writeFileSync(join(cwd, `${name}.exe`), 'not an executable');
      writeFileSync(join(trusted, `${name}.${extension}`), '@echo off\r\necho trusted\r\n');
      const config = isolateProjectStdio({ command: name, args: ['-y', 'palette-package'] }, cwd);
      if (!('command' in config)) throw new Error('Expected stdio');
      const child = spawn(config.command, config.args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
      assert.equal((await output(child)).trim(), 'trusted');
    }
    assert.throws(() => isolateProjectStdio({ command: 'missing-command' }, cwd));
  } finally {
    if (previousPath === undefined) delete process.env['PATH'];
    else process.env['PATH'] = previousPath;
    await refreshUserEnv();
  }
});

async function output(child: ChildProcess): Promise<string> {
  let text = '';
  child.stdout!.on('data', (chunk) => { text += chunk; });
  const [code] = await once(child, 'close');
  assert.equal(code, 0);
  return text;
}

test('the registry Path is read in UTF-8 through cmd, and the machine Path holds system32', { skip: process.platform !== 'win32' }, async () => {
  const output = await readRegistryPathOutput();
  assert.ok(output !== undefined, 'reg.exe answered nothing');
  const registry = parseRegistryPath(output);
  assert.ok(registry !== undefined, `the console never switched to UTF-8: ${output.slice(0, 200)}`);
  assert.match(expandWindowsVariables(registry.machine ?? '', { ...process.env } as Record<string, string>), /\\system32(?:\\)?(?:;|$)/i);
});
