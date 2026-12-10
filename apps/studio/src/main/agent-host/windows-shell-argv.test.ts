import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { cleanupTempFixtures, makeDirWithFiles } from '@studio/fixtures';
import { spawnSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifyDestructiveGit, shellProgramName, windowsCommandTokens, type WindowsShellCommand } from './destructive-git.js';
import { windowsShellCommand } from './shell-approval.js';
import { POWERSHELL_NATIVE_ARGUMENT_CASES, WINDOWS_ADVERSARIAL_COMMANDS } from './windows-shell.test-cases.js';

type Shell = WindowsShellCommand['shell'];
type Delivered = { program: string; args: string[] };
type Observation = { calls: Delivered[]; error: string | undefined };

const windows = process.platform === 'win32';
const bashPath = (path: string): string => path.replaceAll('\\', '/').replace(/^([A-Za-z]):/u, (_match, drive: string) => `/${drive.toLowerCase()}`);
const windowsPowershellPath = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const windowsPowershell = windows ? Bun.which('powershell.exe') ?? (existsSync(windowsPowershellPath) ? windowsPowershellPath : undefined) : undefined;
const powershellPath = join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe');
const powershell = windows ? Bun.which('pwsh.exe') ?? (existsSync(powershellPath) ? powershellPath : undefined) : undefined;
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
    'git status; git diff', 'git status\ngit diff', 'git status | git diff',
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
      '.\\bin\\git.exe status', '.\\bin\\GIT.CMD status', '.\\bin\\git.bat status',
      'git status C:\\temp\\');
  } else {
    commands.push('git status && git diff', 'git status --exit-one || git diff',
      './bin/git.exe status', './bin/git.cmd status', './bin/git.bat status', `'${join(folder, 'with space', 'git.exe').replaceAll('\\', '/')}' status`);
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

function readOptional(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

function delivered(shell: Shell, executable: string, group: { id: string; kind: 'supported' | 'adversarial' | 'argument-forms' | 'chains' }, commands: readonly string[]): Observation[] {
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
  const outputs = commands.map((_command, index) => join(folder, `${group.id}-${group.kind}-${index}.jsonl`));
  const script = join(folder, shell === 'powershell' ? 'cases.ps1' : 'cases.sh');
  const modulePath = group.id === 'windows-powershell' ? '$env:PSModulePath = "$PSHOME\\Modules"\n' : '';
  writeFileSync(script, shell === 'powershell'
    ? `\ufeff$env:PATH = '${join(folder, 'bin')}'\n$env:PATHEXT = '.EXE;.CMD;.BAT'\n${modulePath}` + ['git', 'pnpm', 'npm', 'yarn', 'bun'].map((program) => `$resolved = @(Get-Command ${program} -ErrorAction Stop)[0]; if ($resolved.CommandType -ne 'Application' -or $resolved.Path -ine '${join(folder, 'bin', `${program}.exe`)}') { [Console]::Error.WriteLine('fixture resolution: ${program} -> ' + $resolved.CommandType + ' ' + $resolved.Path); exit 90 }`).join('\n') + '\n' + commands.map((command, index) => {
      const invoke = group.kind === 'supported'
        ? `\n${command}\n`
        : `$command = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(command, 'utf8').toString('base64')}')); & ([scriptblock]::Create($command))`;
      const timePipeline = group.id === 'windows-powershell' && group.kind === 'supported' && command === 'git status | git diff';
      const startTimer = timePipeline ? '$argvPipelineTimer = [System.Diagnostics.Stopwatch]::StartNew(); ' : '';
      const stopTimer = timePipeline ? ' finally { [Console]::WriteLine("Native pipeline: " + $argvPipelineTimer.ElapsedMilliseconds + " ms") }' : '';
      return `$env:ARGV_OUTPUT = '${outputs[index]}'; ${startTimer}try { ${invoke} } catch { [System.IO.File]::WriteAllText('${outputs[index]}.error', $_.Exception.ToString()) }${stopTimer}`;
    }).join('\n')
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
  const pipelineTiming = result.stdout?.match(/^Native pipeline: \d+ ms$/mu)?.[0];
  if (pipelineTiming !== undefined) console.info(`Windows PowerShell 5.1: ${pipelineTiming}`);
  expect({ shell, error: result.error?.message, signal: result.signal }).toEqual({ shell, error: undefined, signal: null });
  if (result.status === 90) throw new Error(`${shell} fixture resolution audit failed: ${result.stderr}`);
  if (group.kind === 'supported') expect({ shell, status: result.status, stderr: result.stderr }).toEqual({ shell, status: 0, stderr: '' });
  return outputs.map((output) => ({
    calls: (readOptional(output) ?? '').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Delivered),
    error: readOptional(`${output}.error`),
  }));
}

describe('real Windows shell argv differential', () => {
  for (const [id, name, shell, executable, version] of [
    ['windows-powershell', 'Windows PowerShell 5.1', 'powershell', windowsPowershell, /^5\.1\./u],
    ['pwsh', 'PowerShell 7', 'powershell', powershell, /^7\./u],
    ['bash', 'bash', 'bash', bash, undefined],
  ] as const) {
    if (executable === undefined && (windows || shell === 'bash')) console.warn(`SKIP: ${name} executable is absent; its real shell argv differential cannot run.`);
    if (version !== undefined) test.skipIf(executable === undefined)(`${name} is available on the Windows runner`, () => {
      const result = spawnSync(executable!, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()'], { encoding: 'utf8', timeout: 29_000 });
      expect({ error: result.error?.message, status: result.status, stderr: result.stderr }).toEqual({ error: undefined, status: 0, stderr: '' });
      expect(result.stdout.trim()).toMatch(version);
    });
    test.skipIf(executable === undefined)(`${name} delivers the supported tokenizer arguments unchanged`, () => {
      const commands = supported(shell);
      const observations = delivered(shell, executable!, { id, kind: 'supported' }, commands);
      commands.forEach((command, index) => {
        const parsed = windowsCommandTokens(command, shell);
        expect({ shell, command, parsed: parsed !== undefined }).toEqual({ shell, command, parsed: true });
        const normalized = (program: string, args: string[]): Delivered => ({ program: shellProgramName(program, true), args });
        expect({ name, command, error: observations[index]!.error }).toEqual({ name, command, error: undefined });
        const trace = observations[index]!.calls.map((row) => normalized(row.program, row.args));
        const predicted = parsed!.commands.map(([program, ...args]) => normalized(program!, args));
        if (command === 'git status | git diff') {
          trace.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
          predicted.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
        }
        expect({ shell, command, delivered: trace }).toEqual({
          shell, command, delivered: predicted,
        });
        expect(asks(command, shell)).toBe(false);
        expect(observations[index]!.calls.some((row) => dangerous([row.program, ...row.args]))).toBe(false);
      });
    }, 30_000);
    test.skipIf(executable === undefined)(`${name} cannot hide destructive argv behind a routine classification`, () => {
      const commands = adversarial();
      const observations = delivered(shell, executable!, { id, kind: 'adversarial' }, commands);
      expect(observations.some(({ calls }) => calls.some((row) => dangerous([row.program, ...row.args])))).toBe(true);
      commands.forEach((command, index) => {
        expect({ shell, command, asks: asks(command, shell), delivered: observations[index] }).toMatchObject({ asks: true });
      });
      console.info(`${name}: checked ${commands.length} adversarial command lines against real shell argv; every form asks.`);
    }, 30_000);
    if (shell === 'powershell') {
      test.skipIf(executable === undefined)(`${name} asks for version-dependent native argument forms`, () => {
        const cases = ['git.exe', 'git.cmd', 'git.bat'].flatMap((program) => POWERSHELL_NATIVE_ARGUMENT_CASES.map(({ command, args }) => ({
          command: command.replace(/^git /u, `${program} `), program, args,
        })));
        const observations = delivered(shell, executable!, { id, kind: 'argument-forms' }, cases.map(({ command }) => command));
        let differences = 0;
        cases.forEach(({ command, program, args }, index) => {
          const observed = observations[index]!;
          expect({ name, command, error: observed.error, invocations: observed.calls.length }).toEqual({ name, command, error: undefined, invocations: 1 });
          const parsed = windowsCommandTokens(command, shell);
          if (parsed !== undefined) expect(parsed.commands).toEqual([[program, ...args]]);
          if (JSON.stringify(observed.calls[0]!.args) !== JSON.stringify(args)) differences++;
          expect({ name, command, delivered: observed.calls, asks: asks(command, shell) }).toMatchObject({ asks: true });
        });
        console.info(`${name}: ${differences} of ${cases.length} native argument forms differed from literal argv; every form asks.`);
        if (id === 'windows-powershell') expect(differences).toBeGreaterThan(0);
      }, 30_000);
      test.skipIf(executable === undefined)(`${name} keeps unsupported chain syntax behind approval`, () => {
        const commands = ['git status && git diff', 'git status --exit-one || git diff'];
        const observations = delivered(shell, executable!, { id, kind: 'chains' }, commands);
        commands.forEach((command, index) => {
          const observed = observations[index]!;
          if (id === 'windows-powershell') {
            expect(observed.error).toContain('ParseException');
            expect(observed.calls).toEqual([]);
          } else {
            expect(observed.error).toBeUndefined();
            expect(observed.calls).toEqual([
              { program: 'git.exe', args: command.includes('--exit-one') ? ['status', '--exit-one'] : ['status'] },
              { program: 'git.exe', args: ['diff'] },
            ]);
          }
          expect(asks(command, shell)).toBe(true);
        });
      }, 30_000);
    }
  }
});
