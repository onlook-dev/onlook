import { expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { executableCommand, npmShim, windowsLaunch } from './windows.js';
import { windowsJobCommand } from './windows-job.js';
import { requiresShellApproval } from '../agent-host/shell-approval.js';
import { parseWindowsProcesses } from '../server/windows.js';
import { codexPlatformTag } from '../codex/paths.js';
import { canonicalPath, setCanonicalPathMapper } from '../lib/canonical-path.js';
import { wslProject } from './wsl.js';

test('the two WSL share prefixes identify the same project on Windows', () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const flags = process.env['STUDIO_FLAGS'];
  try {
    process.env['STUDIO_FLAGS'] = 'wsl-projects';
    setCanonicalPathMapper((path) => wslProject(path)?.hostPath);
    Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' });
    expect(canonicalPath('\\\\wsl$\\Ubuntu\\home\\developer\\project')).toBe('\\\\wsl.localhost\\ubuntu\\home\\developer\\project');
    expect(canonicalPath('\\\\wsl.localhost\\Ubuntu\\home\\developer\\project')).toBe('\\\\wsl.localhost\\ubuntu\\home\\developer\\project');
  } finally {
    setCanonicalPathMapper(() => undefined);
    Object.defineProperty(process, 'platform', descriptor);
    if (flags === undefined) delete process.env['STUDIO_FLAGS'];
    else process.env['STUDIO_FLAGS'] = flags;
  }
});

test('unclassified Windows shell commands cannot bypass approval', () => {
  expect(requiresShellApproval('Bash', 'win32')).toBe(true);
  expect(requiresShellApproval('PowerShell', 'win32')).toBe(true);
  expect(requiresShellApproval('powershell', 'win32')).toBe(true);
  expect(requiresShellApproval('Bash', 'darwin')).toBe(false);
  expect(requiresShellApproval('Read', 'win32')).toBe(false);
});

test('batch launch quotes the executable and arguments without enabling autorun or delayed expansion', () => {
  const command = executableCommand('C:\\Program Files\\node & tools\\npm.cmd', ['install'], 'win32');
  expect(command.args).toEqual(['/d', '/s', '/v:off', '/c', '""C:\\Program Files\\node & tools\\npm.cmd" "install""']);
  expect(command.windowsVerbatimArguments).toBe(true);
  expect(() => executableCommand('npm.cmd', ['%UNSAFE%'], 'win32')).toThrow();
  expect(executableCommand('bun.exe', ['install'], 'win32')).toEqual({ bin: 'bun.exe', args: ['install'] });
});

test('Windows CLI jobs keep untrusted arguments out of PowerShell source and attach atomically at creation', () => {
  const command = windowsJobCommand('C:\\Tools\\node.exe', ['-e', 'console.log("hello & $world")', 'trailing\\']);
  const script = Buffer.from(command.args.at(-1)!, 'base64').toString('utf16le');
  expect(script).not.toContain('console.log');
  expect(script).toContain('limits.basic.flags = 0x2000');
  expect(script).toContain('new IntPtr(0x0002000D)');
  expect(script).toContain('0x00080000 | 0x08000000');
  expect(script.indexOf('Check(UpdateProcThreadAttribute(')).toBeLessThan(script.indexOf('Check(CreateProcess('));
  expect(script).toContain('CloseHandle(job)');
  const line = Buffer.from(script.match(/FromBase64String\('([^']+)'\)/)![1]!, 'base64').toString('utf8');
  expect(line).toContain('"console.log(\\"hello & $world\\")"');
  expect(line).toEndWith('"trailing\\\\"');
});

test('unreadable or fabricated process identities never become owned processes', () => {
  const own = { pid: 123, cwd: 'C:\\Projects\\Onlook', creationTime: '134052000000000001', command: 'node', ports: [3000] };
  expect(parseWindowsProcesses(JSON.stringify([own, { ...own, cwd: null }, { ...own, cwd: 'relative' }, { ...own, pid: -1 }, { ...own, ports: ['3000'] }]))).toEqual([own]);
  expect(() => parseWindowsProcesses('{}')).toThrow();
  expect(codexPlatformTag('win32', 'x64')).toBe('win32-x64');
  expect(codexPlatformTag('win32', 'arm64')).toBeUndefined();
  expect(codexPlatformTag('darwin', 'arm64')).toBe('darwin-arm64');
});

const SHIM_HEAD = '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n';

function scriptShim(target: string, { variables = '', args = '' } = {}): string {
  return `${SHIM_HEAD}${variables}\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" ${args} "%dp0%\\${target}" %*\r\n`;
}

const nativeShim = (target: string): string => `${SHIM_HEAD}"%dp0%\\${target}"   %*\r\n`;

const CODEX = 'node_modules\\@openai\\codex\\bin\\codex.js';
const CLAUDE = 'node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';

test('an npm shim names the program it runs, and any other batch file names none', () => {
  const shim = join('npm', 'codex.cmd');
  expect(npmShim(scriptShim(CODEX), shim)).toEqual({ kind: 'script', script: join('npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js') });
  expect(npmShim(nativeShim(CLAUDE), shim)).toEqual({ kind: 'native', exe: join('npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe') });
  expect(npmShim(scriptShim(CODEX).replaceAll('\r\n', '\n'), shim)?.kind).toBe('script');
  expect(npmShim(scriptShim(CODEX, { variables: '@SET NODE_OPTIONS=--inspect\r\n' }), shim)).toBeUndefined();
  expect(npmShim(scriptShim(CODEX, { args: '--experimental-vm-modules' }), shim)).toBeUndefined();
  expect(npmShim('@ECHO off\r\n"%~dp0node_modules\\tool\\bin\\tool.exe" %*\r\n', shim)).toBeUndefined();
  expect(npmShim(`${nativeShim(CLAUDE)}echo more\r\n`, shim)).toBeUndefined();
  expect(npmShim('@echo off\r\nnode "%~dp0cli.js" %*\r\n', shim)).toBeUndefined();
});

function shimFolder(): string {
  return mkdtempSync(join(tmpdir(), 'npm-shims-'));
}

function place(path: string, text = ''): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, 0o755);
  return path;
}

test('an npm shim on Windows runs its program directly, with every argument as written', () => {
  const root = shimFolder();
  try {
    const npm = join(root, 'npm');
    const json = JSON.stringify({ type: 'stdio', command: 'npx', args: ['a b', '%PATH%'], env: { K: 'v&w' } });
    const script = place(join(npm, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'));
    const codex = place(join(npm, 'codex.cmd'), scriptShim(CODEX));
    const onPath = place(join(root, 'nodejs', 'node.exe'));
    expect(windowsLaunch(codex, ['mcp', 'add-json', 'onlook', json], { PATH: join(root, 'nodejs') }, 'win32')).toEqual({ bin: onPath, args: [script, 'mcp', 'add-json', 'onlook', json], isThroughCmd: false });
    const beside = place(join(npm, 'node.exe'));
    expect(windowsLaunch(codex, ['mcp', 'list'], { PATH: join(root, 'nodejs') }, 'win32').bin).toBe(beside);
    const exe = place(join(npm, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'));
    const claude = place(join(npm, 'claude.cmd'), nativeShim(CLAUDE));
    expect(windowsLaunch(claude, ['mcp', 'add-json', 'onlook', json], {}, 'win32')).toEqual({ bin: exe, args: ['mcp', 'add-json', 'onlook', json], isThroughCmd: false });
    expect(windowsLaunch(claude, ['mcp', 'list'], {}, 'darwin')).toEqual({ bin: claude, args: ['mcp', 'list'], isThroughCmd: false });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a batch file npm did not write, or whose program is gone, goes through cmd.exe and keeps its refusals', () => {
  const root = shimFolder();
  try {
    const npm = join(root, 'npm');
    const own = place(join(npm, 'tool.cmd'), '@echo off\r\nnode "%~dp0cli.js" %*\r\n');
    const gone = place(join(npm, 'codex.cmd'), scriptShim(CODEX));
    for (const bin of [own, gone]) {
      const launch = windowsLaunch(bin, ['mcp', 'list'], { PATH: '' }, 'win32');
      expect(launch.isThroughCmd).toBe(true);
      expect(launch).toMatchObject(executableCommand(bin, ['mcp', 'list'], 'win32'));
      expect(() => windowsLaunch(bin, ['{"type":"http"}'], { PATH: '' }, 'win32')).toThrow();
    }
    place(join(npm, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'));
    expect(windowsLaunch(gone, ['mcp', 'list'], { PATH: '' }, 'win32').isThroughCmd).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an npm shim runs directly only when what it runs is an .exe', () => {
  const root = shimFolder();
  try {
    const npm = join(root, 'npm');
    for (const target of ['node_modules\\tool\\bin\\tool.cmd', 'node_modules\\tool\\bin\\tool.bat', 'node_modules\\tool\\bin\\tool.js']) {
      place(join(npm, ...target.split('\\')));
      const shim = place(join(npm, 'tool.cmd'), nativeShim(target));
      expect(windowsLaunch(shim, ['mcp', 'list'], {}, 'win32')).toMatchObject({ ...executableCommand(shim, ['mcp', 'list'], 'win32'), isThroughCmd: true });
    }
    place(join(npm, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'));
    const codex = place(join(npm, 'codex.cmd'), scriptShim(CODEX));
    for (const name of ['node.cmd', 'node.bat']) {
      const manager = join(root, name.replace('.', '-'));
      place(join(manager, name));
      expect(windowsLaunch(codex, ['mcp', 'list'], { PATH: manager }, 'win32')).toMatchObject({ ...executableCommand(codex, ['mcp', 'list'], 'win32'), isThroughCmd: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
