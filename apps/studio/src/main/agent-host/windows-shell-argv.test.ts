import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { cleanupTempFixtures, makeDirWithFiles } from '@studio/fixtures';
import { spawnSync } from 'node:child_process';
import { linkSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifyDestructiveGit, shellProgramName, windowsCommandTokens, type WindowsShellCommand } from './destructive-git.js';
import { windowsShellCommand } from './shell-approval.js';
import { WINDOWS_ADVERSARIAL_COMMANDS } from './windows-shell.test-cases.js';

type Shell = WindowsShellCommand['shell'];
type Delivered = { program: string; args: string[] };

const windows = process.platform === 'win32';
const bashPath = (path: string): string => path.replaceAll('\\', '/').replace(/^([A-Za-z]):/u, (_match, drive: string) => `/${drive.toLowerCase()}`);
const powershell = windows ? Bun.which('pwsh.exe') : undefined;
const bashCandidates = [
  windows ? join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe') : undefined,
  Bun.which('bash') ?? undefined,
].filter((path): path is string => path !== undefined);
const bash = bashCandidates.find((path) => spawnSync(path, ['--version'], { encoding: 'utf8', timeout: 5_000 }).stdout?.includes('GNU bash'));
const programs = ['git', 'gh', 'pnpm', 'npm', 'yarn', 'bun', 'bash', 'sh', 'cmd', 'powershell', 'pwsh', 'wsl', 'env', 'command', 'timeout'];

let folder: string;

beforeAll(() => {
  folder = makeDirWithFiles({ name: 'shell-argv', files: {
    'echo.ts': `import { appendFileSync } from 'node:fs';
import { basename } from 'node:path';
const args = process.argv.slice(2);
const program = args[0]?.startsWith('--program=') ? args.shift().slice(10) : basename(process.execPath);
appendFileSync(process.env.ARGV_OUTPUT, JSON.stringify({ program, args }) + '\\n');
process.exitCode = args.includes('--exit-one') ? 1 : 0;
`,
  } });
  const binary = join(folder, 'echo.exe');
  const compiled = spawnSync(process.execPath, ['build', join(folder, 'echo.ts'), '--compile', '--outfile', binary], { encoding: 'utf8', timeout: 30_000 });
  expect({ status: compiled.status, error: compiled.error?.message, stderr: compiled.stderr }).toEqual({ status: 0, error: undefined, stderr: expect.any(String) });
  mkdirSync(join(folder, 'bin'));
  mkdirSync(join(folder, 'with space'));
  for (const program of programs) {
    linkSync(binary, join(folder, 'bin', `${program}.exe`));
    if (!windows) linkSync(binary, join(folder, 'bin', program));
    for (const extension of ['cmd', 'bat']) {
      writeFileSync(join(folder, 'bin', `${program}.${extension}`), windows
        ? `:; exec '${bashPath(binary)}' --program=${program}.${extension} "$@"\n@"%~dp0..\\echo.exe" --program=${program}.${extension} %*\r\n`
        : `#!/bin/sh\nexec '${binary}' --program=${program}.${extension} "$@"\n`, { mode: 0o755 });
    }
  }
  linkSync(binary, join(folder, 'with space', 'git.exe'));
}, 30_000);

afterAll(cleanupTempFixtures);

function supported(shell: Shell): string[] {
  const commands = [
    'git status', 'git\tstatus', "git 'status' 'topic name'", 'git "status" "topic name"',
    'git status "a,b"', 'git status "--hard"', 'git.exe status',
    'git.cmd status "topic name"', 'git.bat status "topic name"',
    'git status; git diff', 'git status\ngit diff', 'git status && git diff',
    'git status --exit-one || git diff', 'git status | git diff',
  ];
  if (windows) commands.push('GIT.EXE status', 'Git.CmD status', 'GIT.BAT status');
  for (const runner of ['pnpm', 'npm', 'yarn', 'bun']) {
    for (const prefix of ['', 'run ', '-- ', 'run -- ', 'build ', 'run build -- ']) {
      commands.push(`${runner} ${prefix}git status`, `${runner}.cmd ${prefix}git status`, `${runner}.bat ${prefix}git status`);
    }
    const options = runner === 'pnpm' ? ['--dir', '-C'] : [runner === 'npm' ? '--prefix' : '--cwd'];
    for (const option of options) {
      commands.push(`${runner} ${option} "project folder" run build -- --mode production`, `${runner}.exe ${option}=project run git status`);
    }
  }
  if (shell === 'powershell') {
    commands.push('& git status', "& 'git.exe' status", '& "git.exe" status',
      `${join(folder, 'bin', 'git.exe')} status`,
      `${join(folder, 'bin', 'GIT.EXE').toUpperCase()} status`,
      `& '${join(folder, 'with space', 'git.exe')}' status`,
      '.\\bin\\git.exe status', '.\\bin\\GIT.CMD status', '.\\bin\\git.bat status');
  } else {
    commands.push('./bin/git.exe status', './bin/git.cmd status', './bin/git.bat status', `'${join(folder, 'with space', 'git.exe').replaceAll('\\', '/')}' status`);
  }
  return commands;
}

function adversarial(): string[] {
  return [
    ...WINDOWS_ADVERSARIAL_COMMANDS.map((command) => command.replace('C:\\tools\\', join(folder, 'bin') + '/')),
    'git.exe push -fu origin topic', 'git.exe branch -dr origin/topic',
    'git reset "HEAD~1" --hard', 'git status; git push --force',
  ];
}

function asks(command: string, shell: Shell): boolean {
  const parsed = windowsShellCommand(command, shell === 'powershell');
  return parsed === undefined || classifyDestructiveGit(parsed) !== undefined;
}

function dangerous(args: readonly string[]): boolean {
  const words = args.flatMap((argument) => argument.split(/[\s'"]+/u)).filter(Boolean);
  return words.some((word, index) => {
    if (shellProgramName(word, true) !== 'git') return false;
    const rest = words.slice(index + 1);
    return (rest.includes('reset') && rest.includes('--hard')) ||
      (rest.includes('branch') && rest.some((value) => value === '--delete' || /^-[^-]*[dD]/u.test(value))) ||
      (rest.includes('push') && rest.some((value) => /^--(?:force|delete)|^-[^-]*[fd]|^[:+].+/u.test(value)));
  });
}

function delivered(shell: Shell, executable: string, group: string, commands: readonly string[]): Delivered[][] {
  for (const command of commands) {
    for (const segment of command.split(/&&|\|\||[;|\n]/u)) {
      const head = segment.trimStart().replace(/^&\s*/u, '').match(/^(?:'([^']+)'|"([^"]+)"|([^\s]+))/u);
      const program = (head?.[1] ?? head?.[2] ?? head?.[3] ?? '').replaceAll('\\', '/').toLowerCase();
      const basename = program.slice(program.lastIndexOf('/') + 1).replace(/\.(exe|cmd|bat)$/u, '');
      const directory = program.slice(0, program.lastIndexOf('/') + 1);
      const allowedDirectories = ['', './bin/', `${join(folder, 'bin').replaceAll('\\', '/').toLowerCase()}/`, `${join(folder, 'with space').replaceAll('\\', '/').toLowerCase()}/`];
      expect({ command, fixtureOnly: programs.includes(basename) && allowedDirectories.includes(directory) }).toEqual({ command, fixtureOnly: true });
    }
  }
  const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
  const outputs = commands.map((_command, index) => join(folder, `${shell}-${group}-${index}.jsonl`));
  const script = join(folder, shell === 'powershell' ? 'cases.ps1' : 'cases.sh');
  writeFileSync(script, shell === 'powershell'
    ? `\ufeff$env:PATH = '${join(folder, 'bin')}'\n$env:PATHEXT = '.EXE;.CMD;.BAT'\n` + ['git', 'pnpm', 'npm', 'yarn', 'bun'].map((program) => `$resolved = @(Get-Command ${program} -ErrorAction Stop)[0]; if ($resolved.CommandType -ne 'Application' -or $resolved.Path -ine '${join(folder, 'bin', `${program}.exe`)}') { [Console]::Error.WriteLine('fixture resolution: ${program} -> ' + $resolved.CommandType + ' ' + $resolved.Path); exit 90 }`).join('\n') + '\n' + commands.map((command, index) => `$env:ARGV_OUTPUT = '${outputs[index]}'; try { ${command}\n } catch { }`).join('\n')
    : `export PATH=${quote(bashPath(join(folder, 'bin')))}\nhash -r\n` + ['git', 'pnpm', 'npm', 'yarn', 'bun'].map((program) => `case "$(type -P ${program})" in "$PATH/"*) ;; *) exit 90 ;; esac`).join('\n') + '\n' + commands.map((command, index) => `export ARGV_OUTPUT=${quote(outputs[index]!)}\n${command}\n`).join('\n'));
  const systemRoot = process.env['SystemRoot'];
  const result = spawnSync(executable, shell === 'powershell'
    ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script]
    : ['--noprofile', '--norc', script], {
    cwd: folder,
    encoding: 'utf8',
    timeout: 29_000,
    env: {
      PATH: join(folder, 'bin'),
      PATHEXT: '.EXE;.CMD;.BAT',
      ...(systemRoot === undefined ? {} : { SystemRoot: systemRoot, WINDIR: systemRoot, ComSpec: join(systemRoot, 'System32', 'cmd.exe') }),
      ...(process.env['TEMP'] === undefined ? {} : { TEMP: process.env['TEMP'] }),
    },
  });
  expect({ shell, error: result.error?.message, signal: result.signal }).toEqual({ shell, error: undefined, signal: null });
  if (result.status === 90) throw new Error(`${shell} fixture resolution audit failed: ${result.stderr}`);
  if (group === 'supported') expect({ shell, status: result.status, stderr: result.stderr }).toEqual({ shell, status: 0, stderr: '' });
  return outputs.map((output) => {
    try {
      return readFileSync(output, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Delivered);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
      throw error;
    }
  });
}

describe('real Windows shell argv differential', () => {
  test.skipIf(!windows)('PowerShell is available on the Windows runner', () => {
    expect(powershell).toBeDefined();
  });
  for (const [shell, executable] of [['powershell', powershell], ['bash', bash]] as const) {
    if (shell === 'bash' && executable === undefined) console.warn('SKIP: GNU Bash is not installed; real Bash argv differential cannot run.');
    test.skipIf(executable === undefined)(`${shell} delivers the supported tokenizer arguments unchanged`, () => {
      const commands = supported(shell);
      const observations = delivered(shell, executable!, 'supported', commands);
      commands.forEach((command, index) => {
        const parsed = windowsCommandTokens(command, shell);
        expect({ shell, command, parsed: parsed !== undefined }).toEqual({ shell, command, parsed: true });
        const normalized = (program: string, args: string[]): Delivered => ({ program: shellProgramName(program, true), args });
        const trace = observations[index]!.map((row) => normalized(row.program, row.args));
        const predicted = parsed!.commands.map(([program, ...args]) => normalized(program!, args));
        if (command === 'git status | git diff') {
          trace.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
          predicted.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
        }
        expect({ shell, command, delivered: trace }).toEqual({
          shell, command, delivered: predicted,
        });
        expect(asks(command, shell)).toBe(false);
        expect(observations[index]!.some((row) => dangerous([row.program, ...row.args]))).toBe(false);
      });
    }, 30_000);
    test.skipIf(executable === undefined)(`${shell} cannot hide destructive argv behind a routine classification`, () => {
      const commands = adversarial();
      const observations = delivered(shell, executable!, 'adversarial', commands);
      expect(observations.some((rows) => rows.some((row) => dangerous([row.program, ...row.args])))).toBe(true);
      commands.forEach((command, index) => {
        expect({ shell, command, asks: asks(command, shell), delivered: observations[index] }).toMatchObject({ asks: true });
      });
      console.info(`${shell}: checked ${commands.length} adversarial command lines against real shell argv; every form asks.`);
    }, 30_000);
  }
});
