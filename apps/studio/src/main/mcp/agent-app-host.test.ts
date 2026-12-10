import { afterEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { peekLinesForTesting, recordLinesForTesting, resetLogForTesting } from '../log/index.js';
import { appFolders, childEnv, cliArgs, placesFor, scratchClaude, signInBook, signInCommand, signInOutputTail, spawnSignIn } from './agent-app-host.js';

describe('a sign-in that needs a terminal', () => {
  test('runs under script on macOS, so the CLI gets one with nobody typing into it', () => {
    expect(signInCommand('/bin/claude', ['mcp', 'login', 'onlook'], true, 'darwin')).toEqual(['/usr/bin/script', ['-q', '/dev/null', '/bin/claude', 'mcp', 'login', 'onlook']]);
  });

  test('runs as itself where it needs none, or where script is not macOS’s', () => {
    expect(signInCommand('/bin/codex', ['mcp', 'login', 'onlook'], false, 'darwin')).toEqual(['/bin/codex', ['mcp', 'login', 'onlook']]);
    expect(signInCommand('/bin/claude', ['mcp', 'login', 'onlook'], true, 'win32')).toEqual(['/bin/claude', ['mcp', 'login', 'onlook']]);
  });

  test('starts the CLI and keeps it running while it waits on the browser, with a terminal on macOS', async () => {
    const waiting = "process.stdout.write('waiting tty:' + process.stdin.isTTY + '\\n'); setTimeout(() => {}, 10000);";
    const child = spawnSignIn(process.execPath, ['-e', waiting], { terminal: true, platform: process.platform, cwd: tmpdir(), env: { HOME: homedir() } });
    try {
      const first = await new Promise<string>((resolve) => {
        let output = '';
        child.stdout?.on('data', (chunk) => {
          output += String(chunk);
          if (output.includes('\n')) resolve(output);
        });
        child.once('exit', (code) => resolve(`exited ${String(code)}: ${output}`));
      });
      expect(first).toContain('waiting');
      if (process.platform === 'darwin') expect(first).toContain('tty:true');
      expect(child.exitCode).toBeNull();
    } finally {
      child.kill();
    }
  });

  test('gives a terminal sign-in no input, since macOS script quits at once on a pipe', () => {
    for (const platform of ['linux', 'win32'] as const) {
      const child = spawnSignIn(process.execPath, ['-e', ''], { terminal: true, platform, cwd: tmpdir(), env: { HOME: homedir() } });
      expect(child.stdin).toBeNull();
      child.kill();
    }
    const piped = spawnSignIn(process.execPath, ['-e', ''], { terminal: false, platform: 'linux', cwd: tmpdir(), env: { HOME: homedir() } });
    expect(piped.stdin).not.toBeNull();
    piped.kill();
  });
});

describe('what a sign-in printed', () => {
  test('keeps its last lines for the log, without terminal codes, addresses or the home folder', () => {
    const home = join(tmpdir(), 'person');
    const printed = `^D\b\b\u001b[0m\u001b]8;;https://mcp.example.com/authorize?state=secret\u0007Open this link\u001b]8;;\u0007\r\nWaiting for authorization…\r\n\u001b[31mCouldn’t read ${home}/.claude.json\u001b[39m\r\n`;
    expect(signInOutputTail(printed, home)).toBe('Waiting for authorization… / Couldn’t read ~/.claude.json');
    expect(signInOutputTail('see https://example.com/x?code=1 now', '')).toBe('see <url> now');
  });
});

describe('the sign-ins Onlook started', () => {
  test('one that could not start is no longer running, and is heard as ended', async () => {
    const ended: string[] = [];
    const book = signInBook((id, code) => ended.push(`${id} ${String(code)}`));
    const code = await book.start('codex', spawn(join(tmpdir(), 'no-such-cli-for-agent-apps'), [], { stdio: 'ignore' }), 'mcp add');
    expect(code).toBe(127);
    expect(book.has('codex')).toBe(false);
    expect(ended).toEqual(['codex 127']);
  });

  test('one that exits on its own is heard as ended; one stopped is not', async () => {
    const ended: string[] = [];
    const book = signInBook((id, code) => ended.push(`${id} ${String(code)}`));
    expect(await book.start('claude-code', spawn(process.execPath, ['-e', ''], { stdio: 'ignore' }), 'mcp login')).toBe(0);
    const stopped = book.start('codex', spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'ignore' }), 'mcp login');
    expect(book.has('codex')).toBe(true);
    book.stop('codex');
    await stopped;
    expect(book.has('codex')).toBe(false);
    expect(ended).toEqual(['claude-code 0']);
  });

  test('one that quits without signing in is heard as exited, with its code', async () => {
    const ended: string[] = [];
    const book = signInBook((id, code, cause) => ended.push(`${id} ${String(code)} ${cause}`));
    expect(await book.start('claude-code', spawn(process.execPath, ['-e', 'process.exit(1)'], { stdio: 'ignore' }), 'mcp login')).toBe(1);
    expect(ended).toEqual(['claude-code 1 exited']);
  });

  test('one still waiting when its time runs out is stopped and heard as timed out', async () => {
    const ended: string[] = [];
    const book = signInBook((id, _code, cause) => ended.push(`${id} ${cause}`), { timeoutMs: 50 });
    await book.start('codex', spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'ignore' }), 'mcp login');
    expect(book.has('codex')).toBe(false);
    expect(ended).toEqual(['codex timed-out']);
  });

  test('what it printed last reaches the local log, including what a process it left behind printed after it exited', async () => {
    recordLinesForTesting();
    try {
      const book = signInBook(() => {}, { home: '' });
      const late = "setTimeout(() => process.stdout.write('Authorization timed out\\n'), 200)";
      const parent = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(late)}], { stdio: 'inherit' }); process.stdout.write('Opening the browser\\n'); process.exit(0);`;
      const child = spawn(process.execPath, ['-e', parent], { stdio: ['ignore', 'pipe', 'pipe'] });
      await book.start('claude-code', child, 'mcp login');
      const line = peekLinesForTesting().find((item) => item.msg === 'agent app sign-in ended');
      expect(line?.['stdout']).toBe('Opening the browser / Authorization timed out');
    } finally {
      resetLogForTesting();
    }
  });

  test('one that ignores the stop when its time runs out is killed, and still heard as timed out', async () => {
    const ended: string[] = [];
    const book = signInBook((id, _code, cause) => ended.push(`${id} ${cause}`), { timeoutMs: 50, killGraceMs: 50 });
    const stubborn = "process.on('SIGTERM', () => {}); setTimeout(() => {}, 10000);";
    const child = spawn(process.execPath, ['-e', stubborn], { stdio: 'ignore' });
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    await book.start('codex', child, 'mcp login');
    expect(ended).toEqual(['codex timed-out']);
  });
});

describe('a scratch home for agent apps', () => {
  const before = process.env['STUDIO_AGENT_APPS_HOME'];
  afterEach(() => {
    if (before === undefined) delete process.env['STUDIO_AGENT_APPS_HOME'];
    else process.env['STUDIO_AGENT_APPS_HOME'] = before;
  });
  const shell = { HOME: homedir(), CLAUDE_CONFIG_DIR: '/person/claude', CODEX_HOME: '/person/codex', PATH: '/usr/bin' };

  test('is the only place Onlook reads and writes, whatever the shell names', () => {
    process.env['STUDIO_AGENT_APPS_HOME'] = '/scratch/apps-home';
    const places = placesFor(shell);
    expect(places).toEqual({ home: '/scratch/apps-home' });
    const env = childEnv(shell, places);
    expect(env['HOME']).toBe('/scratch/apps-home');
    expect(env['CLAUDE_CONFIG_DIR']).toBeUndefined();
    expect(env['CODEX_HOME']).toBeUndefined();
    expect(appFolders(places.home)).toEqual(['/scratch/apps-home/Applications']);
  });

  test('signs nothing in or out and checks no sign-in, since the CLIs keep those in the Keychain', () => {
    for (const act of ['login', 'logout', 'get', 'list']) expect(cliArgs('claude', ['mcp', act, 'onlook'], true)).toBeUndefined();
    for (const act of ['login', 'logout', 'list']) expect(cliArgs('codex', ['mcp', act, 'onlook'], true)).toBeUndefined();
    expect(cliArgs('claude', ['mcp', 'add', '--scope', 'user', 'onlook', 'https://x'], true)).toEqual(['mcp', 'add', '--scope', 'user', 'onlook', 'https://x']);
  });

  test('runs only the STUDIO_CLAUDE_BIN stand-in for Claude Code, never the machine’s Claude CLI', () => {
    const stub = process.env['STUDIO_CLAUDE_BIN'];
    try {
      delete process.env['STUDIO_CLAUDE_BIN'];
      expect(scratchClaude()).toBeUndefined();
      process.env['STUDIO_CLAUDE_BIN'] = '/scratch/claude-shim/claude.mjs';
      expect(scratchClaude()).toBe('/scratch/claude-shim/claude.mjs');
    } finally {
      if (stub === undefined) delete process.env['STUDIO_CLAUDE_BIN'];
      else process.env['STUDIO_CLAUDE_BIN'] = stub;
    }
  });

  test('keeps the sign-in Codex’s add starts in a file under that folder', () => {
    expect(cliArgs('codex', ['mcp', 'add', 'onlook', '--url', 'https://x'], true)).toEqual(['-c', 'mcp_oauth_credentials_store="file"', 'mcp', 'add', 'onlook', '--url', 'https://x']);
    expect(cliArgs('codex', ['mcp', 'get', 'onlook', '--json'], true)).toEqual(['-c', 'mcp_oauth_credentials_store="file"', 'mcp', 'get', 'onlook', '--json']);
  });

  test('absent, the person’s own home, config folders and /Applications are used', () => {
    delete process.env['STUDIO_AGENT_APPS_HOME'];
    const places = placesFor(shell);
    expect(places.home).toBe(homedir());
    expect(places.codexHome).toBe('/person/codex');
    expect(childEnv(shell, places)['CODEX_HOME']).toBe('/person/codex');
    expect(appFolders(places.home)).toContain('/Applications');
    expect(cliArgs('codex', ['mcp', 'logout', 'onlook'], false)).toEqual(['mcp', 'logout', 'onlook']);
  });
});
