import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { spawn as spawnPty } from 'node-pty';
import { authorizeUrlIn, holdTerminal, releaseWindowsTerminal, runAgentCli, signInBook, spawnSignIn, spawnTerminalSignIn } from './agent-app-host.js';

const ORIGIN = 'http://127.0.0.1:47820';
const URL_PRINTED = `${ORIGIN}/authorize?response_type=code&state=s1`;

const isWindows = process.platform === 'win32';

after(() => {
  setTimeout(() => {
    process.stderr.write(`agent-app-host.pty.ts left ${process.getActiveResourcesInfo().join(', ')} open after its tests\n`);
    process.exit(1);
  }, 10_000).unref();
});

const TERMINAL_ENV: Record<string, string> = { HOME: homedir(), PATH: process.env['PATH'] ?? '', ...(process.env['SystemRoot'] === undefined ? {} : { SystemRoot: process.env['SystemRoot'] }) };

describe('a sign-in Onlook answers in a terminal of its own', () => {
  it('gets a terminal, prints where to sign in, and keeps waiting for the answer instead of reading an end of input', async () => {
    const waiting = `process.stdout.write('tty:' + process.stdin.isTTY + '\\n${URL_PRINTED}\\nPaste the URL: '); process.stdin.on('end', () => process.exit(3)); process.stdin.resume();`;
    const child = spawnTerminalSignIn(process.execPath, ['-e', waiting], { cwd: tmpdir(), env: TERMINAL_ENV });
    let output = '';
    child.stdout?.on('data', (chunk) => {
      output += String(chunk);
    });
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    const started = Date.now();
    while (authorizeUrlIn(output, ORIGIN) === undefined && Date.now() - started < 10_000) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.match(output, /tty:true/);
    assert.equal(authorizeUrlIn(output, ORIGIN), URL_PRINTED);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(child.exitCode, null);
    assert.equal(child.kill(), true);
    assert.notEqual(await exited, 3);
  });

  it('is read whole when the CLI prints a long address in two writes, as a link and as text', async () => {
    const url = `${ORIGIN}/authorize?response_type=code&client_id=https%3A%2F%2Fclaude.ai%2Foauth%2Fclaude-code-client-metadata&code_challenge=${'A'.repeat(43)}&code_challenge_method=S256&redirect_uri=http%3A%2F%2Flocalhost%3A41463%2Fcallback&state=${'s'.repeat(43)}&scope=mcp%3Atools%20offline_access&resource=${encodeURIComponent(`${ORIGIN}/mcp`)}&prompt=${'p'.repeat(200)}`;
    for (const [first, second] of [
      [`Visit:\r\n  \u001b]8;;${url}\u001b\\${url.slice(0, 300)}`, `${url.slice(300)}\u001b]8;;\u001b\\\r\nPaste the URL: `],
      [`Visit:\r\n  ${url.slice(0, 300)}`, `${url.slice(300)}\r\nPaste the URL: `],
    ]) {
      const printing = `process.stdout.write(${JSON.stringify(first)}); setTimeout(() => process.stdout.write(${JSON.stringify(second)}), 400); setTimeout(() => {}, 20_000);`;
      const child = spawnTerminalSignIn(process.execPath, ['-e', printing], { cwd: tmpdir(), env: TERMINAL_ENV });
      let output = '';
      child.stdout?.on('data', (chunk) => {
        output += String(chunk);
      });
      const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
      await until('the address to be printed', () => authorizeUrlIn(output, ORIGIN) !== undefined);
      assert.equal(authorizeUrlIn(output, ORIGIN), url);
      child.kill();
      await exited;
    }
  });
});

describe('an answer typed into that terminal', () => {
  it('reaches the CLI as the line it reads at its prompt', async () => {
    const reading = `process.stdout.write('Paste the URL: '); let line = ''; process.stdin.on('data', (d) => { line += d; if (line.includes('\\r') || line.includes('\\n')) { process.stdout.write('\\ngot:' + line.trim() + '\\n'); process.exit(0); } }); process.stdin.resume();`;
    const child = spawnTerminalSignIn(process.execPath, ['-e', reading], { cwd: tmpdir(), env: TERMINAL_ENV });
    let output = '';
    child.stdout?.on('data', (chunk) => {
      output += String(chunk);
    });
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    const started = Date.now();
    while (!output.includes('Paste the URL:') && Date.now() - started < 10_000) await new Promise((resolve) => setTimeout(resolve, 20));
    child.write?.('http://127.0.0.1:5555/callback?code=c&state=s1\r');
    assert.equal(await exited, 0);
    assert.match(output, /got:http:\/\/127\.0\.0\.1:5555\/callback\?code=c&state=s1/);
  });

  it('is every byte the CLI reads, with nothing Onlook said to the terminal itself before it', async () => {
    const answer = 'http://127.0.0.1:5555/callback?code=c&state=s1';
    const reading = `process.stdin.setRawMode(true); let read = ''; process.stdin.on('data', (d) => { read += d; if (read.includes('\\r')) { process.stdout.write('\\nread:' + JSON.stringify(read) + '\\n'); process.exit(0); } }); process.stdin.resume(); process.stdout.write('Paste the URL: ');`;
    const child = spawnTerminalSignIn(process.execPath, ['-e', reading], { cwd: tmpdir(), env: TERMINAL_ENV });
    let output = '';
    child.stdout?.on('data', (chunk) => {
      output += String(chunk);
    });
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    await until('the CLI’s prompt', () => output.includes('Paste the URL:'));
    child.write?.(`${answer}\r`);
    assert.equal(await exited, 0);
    assert.equal(JSON.parse(/read:(".*")/.exec(output)?.[1] ?? 'null'), `${answer}\r`);
  });
});

describe('a terminal Onlook holds', () => {
  it('keeps an error on its socket, and a write after the CLI has gone, out of main’s uncaught errors', async () => {
    const terminal = spawnPty(process.execPath, ['-e', ''], { cols: 80, rows: 10, cwd: tmpdir(), env: TERMINAL_ENV, ...(isWindows ? { useConptyDll: true } : {}) });
    const write = holdTerminal(terminal);
    await new Promise<void>((resolve) => terminal.onExit(() => resolve()));
    if (isWindows) releaseWindowsTerminal(terminal, false);
    write('late\r');
    assert.doesNotThrow(() => (terminal as unknown as { emit: (event: string, error: Error) => void }).emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })));
  });

  it('ends the CLI when its sign-in is stopped with a signal, on Windows too, where the terminal takes none', async () => {
    const child = spawnTerminalSignIn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { cwd: tmpdir(), env: TERMINAL_ENV });
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    assert.equal(child.kill('SIGKILL'), true);
    await exited;
    assert.notEqual(child.exitCode, null);
  });
});

const PRINT_ARGS = 'process.stdout.write(JSON.stringify(process.argv.slice(1)))';

describe('an agent app CLI Onlook runs', () => {
  const env = { HOME: homedir(), PATH: process.env['PATH'] ?? '', SystemRoot: process.env['SystemRoot'] ?? '' };

  it('answers 127 with the reason when it cannot start', async () => {
    const run = await runAgentCli(join(tmpdir(), 'no-such-agent-cli'), ['mcp', 'list'], { cwd: tmpdir(), env, timeoutMs: 10_000 });
    assert.equal(run.code, 127);
    assert.equal(run.error, 'ENOENT');
  });

  it('keeps what the CLI printed to stderr when it fails', async () => {
    const run = await runAgentCli(process.execPath, ['-e', 'process.stderr.write("MCP server onlook already exists"); process.exit(1)'], { cwd: tmpdir(), env, timeoutMs: 10_000 });
    assert.equal(run.code, 1);
    assert.equal(run.err, 'MCP server onlook already exists');
  });

  it('is stopped once it outlives its bound, and answers as failed', async () => {
    const started = Date.now();
    const run = await runAgentCli(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { cwd: tmpdir(), env, timeoutMs: 200 });
    assert.notEqual(run.code, 0);
    assert.ok(Date.now() - started < 10_000, 'the run ended when the CLI did, not when it was stopped');
  });
});

const SHIM_HEAD = '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n';
const scriptShim = (target: string): string => `${SHIM_HEAD}\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*\r\n`;
const nativeShim = (target: string): string => `${SHIM_HEAD}"%dp0%\\${target}"   %*\r\n`;
const AGENT_SCRIPT = `const { spawn } = require('node:child_process');
const marker = process.env.CHILD_PID_FILE;
if (marker) {
  const held = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  require('node:fs').writeFileSync(marker, String(held.pid));
  setTimeout(() => {}, 60000);
}
process.stdout.write(JSON.stringify(process.argv.slice(2)));
`;

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(what: string, isDone: () => boolean): Promise<void> {
  const started = Date.now();
  while (!isDone()) {
    if (Date.now() - started > 15_000) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function outputOf(child: ReturnType<typeof spawnSignIn>): Promise<{ code: number | null; out: string }> {
  let out = '';
  child.stdout?.on('data', (chunk) => {
    out += String(chunk);
  });
  return new Promise((resolve) => child.once('close', (code) => resolve({ code, out })));
}

describe('an agent app installed through npm on Windows', { skip: !isWindows }, () => {
  const root = isWindows ? mkdtempSync(join(tmpdir(), 'npm agent & shims-')) : '';
  after(() => {
    if (root !== '') rmSync(root, { recursive: true, force: true });
  });
  const env = { ...process.env } as Record<string, string>;
  const npm = join(root, 'npm');
  const place = (path: string, text: string): string => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return path;
  };
  if (isWindows) {
    place(join(npm, 'node_modules', 'agent', 'cli.js'), AGENT_SCRIPT);
    mkdirSync(join(npm, 'node_modules', 'native'), { recursive: true });
    symlinkSync(dirname(process.execPath), join(npm, 'node_modules', 'native', 'bin'), 'junction');
  }
  const scriptCli = isWindows ? place(join(npm, 'agent.cmd'), scriptShim('node_modules\\agent\\cli.js')) : '';
  const nativeCli = isWindows ? place(join(npm, 'native.cmd'), nativeShim(`node_modules\\native\\bin\\${process.execPath.split('\\').at(-1)}`)) : '';
  const ownCli = isWindows ? place(join(npm, 'own.cmd'), '@echo off\r\nnode "%~dp0node_modules\\agent\\cli.js" %*\r\n') : '';
  const json = JSON.stringify({ type: 'stdio', command: 'npx', args: ['a b', '%PATH%', 'x^y'], env: { K: 'v&w|z' } });

  it('starts through its .cmd shim and hears every argument as written', async () => {
    const added = await outputOf(spawnSignIn(scriptCli, ['mcp', 'add', 'onlook', '--url', 'http://127.0.0.1:47820/mcp/abc'], { cwd: root, env }));
    assert.equal(added.code, 0);
    assert.deepEqual(JSON.parse(added.out), ['mcp', 'add', 'onlook', '--url', 'http://127.0.0.1:47820/mcp/abc']);
    const script = await runAgentCli(scriptCli, ['mcp', 'add-json', 'onlook', json], { cwd: root, env, timeoutMs: 15_000 });
    assert.equal(script.code, 0, script.error);
    assert.deepEqual(JSON.parse(script.out), ['mcp', 'add-json', 'onlook', json]);
    const native = await runAgentCli(nativeCli, ['-e', PRINT_ARGS, 'mcp', 'add-json', 'onlook', json], { cwd: root, env, timeoutMs: 15_000 });
    assert.equal(native.code, 0, native.error);
    assert.deepEqual(JSON.parse(native.out), ['mcp', 'add-json', 'onlook', json]);
  });

  for (const [shape, cli] of [['its npm shim', scriptCli], ['a batch file npm did not write', ownCli]] as const) {
    it(`signs in through ${shape} in a terminal of its own, hearing every argument as written`, async () => {
      const child = spawnTerminalSignIn(cli, ['mcp', 'login', 'onlook', '--no-browser'], { cwd: root, env });
      let out = '';
      child.stdout?.on('data', (chunk) => {
        out += String(chunk);
      });
      const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
      await until('the CLI to print what it heard', () => out.includes('"--no-browser"]'));
      assert.match(out, /\["mcp","login","onlook","--no-browser"\]/);
      assert.equal(await exited, 0);
    });
  }

  for (const [shape, cli] of [['an npm shim', scriptCli], ['a batch file npm did not write', ownCli]] as const) {
    it(`ends everything ${shape} started when its sign-in is stopped`, async () => {
      const marker = join(root, `${shape.replaceAll(' ', '-')}.pid`);
      const book = signInBook(() => {}, { home: root });
      const ended = book.start('codex', spawnSignIn(cli, ['mcp', 'login', 'onlook'], { cwd: root, env: { ...env, CHILD_PID_FILE: marker } }), 'mcp login');
      await until('the CLI to start its own child', () => existsSync(marker) && readFileSync(marker, 'utf8') !== '');
      const held = Number(readFileSync(marker, 'utf8'));
      assert.equal(isRunning(held), true);
      book.stop('codex');
      await ended;
      await until('the CLI\'s own child to end', () => !isRunning(held));
    });
  }

  it('runs a batch file npm did not write through cmd.exe, and answers a refused argument without throwing', async () => {
    const plain = await runAgentCli(ownCli, ['mcp', 'list', '--json'], { cwd: root, env, timeoutMs: 15_000 });
    assert.equal(plain.code, 0, plain.error);
    assert.deepEqual(JSON.parse(plain.out), ['mcp', 'list', '--json']);
    const refused = await runAgentCli(ownCli, ['mcp', 'add-json', 'onlook', json], { cwd: root, env, timeoutMs: 15_000 });
    assert.equal(refused.code, 127);
  });
});
