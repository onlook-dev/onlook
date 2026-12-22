import { afterEach, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { peekLinesForTesting, recordLinesForTesting, resetLogForTesting } from '../log/index.js';
import { agentCliFacts, agentSignIns, canRunAgentCli, answerPrinted, appFolders, desktopClaude, authorizeUrlIn, childEnv, cliArgs, findAgentCli, hasAgentApp, hasLocalSignIns, hostEnvironment, installedOffPath, isRefusedStart, locateAgentCli, localSignInsOf, offerLocalStartup, onLocalSignInsChanged, placesFor, scratchClaude, signInBook, signInOutputTail, spawnSignIn, failedSignIn, terminalSignIns } from './agent-app-host.js';
import { CLAUDE_CODE_CLIENT, CODEX_CLIENT, type Approval, type LocalAuth } from './local-auth.js';

describe('a sign-in that waits on the browser', () => {
  test('keeps its input open, so the CLI never reads an end of input while it waits', () => {
    const child = spawnSignIn(process.execPath, ['-e', ''], { cwd: tmpdir(), env: { HOME: homedir() } }) as ChildProcess;
    expect(child.stdin).not.toBeNull();
    child.kill();
  });
});

describe('the sign-in address a CLI printed', () => {
  const origin = 'http://127.0.0.1:47820';
  const url = `${origin}/authorize?response_type=code&client_id=https%3A%2F%2Fclaude.ai%2Foauth%2Fclaude-code-client-metadata&state=s1`;

  test('is found once printed in full, inside a terminal link or on its own line', () => {
    expect(authorizeUrlIn(`Open this link:\r\n${url}\r\nPaste the URL:`, origin)).toBe(url);
    expect(authorizeUrlIn(`\u001b]8;;${url}\u0007Open\u001b]8;;\u0007`, origin)).toBe(url);
  });

  test('is not read while it is still arriving, or when it is another server’s', () => {
    expect(authorizeUrlIn(`Open this link:\r\n${url}`, origin)).toBeUndefined();
    expect(authorizeUrlIn(`${url.replace('47820', '47821')}\n`, origin)).toBeUndefined();
    expect(authorizeUrlIn(`\u001b]8;;${url.slice(0, 60)}`, origin)).toBeUndefined();
  });

  test('is read whole when a terminal redraw puts codes that move nothing inside it', () => {
    const [head, tail] = [url.slice(0, 60), url.slice(60)];
    expect(authorizeUrlIn(`Visit:\r\n  ${head}\u001b[?25l\u001b[m${tail}\u001b[?25h\r\n`, origin)).toBe(url);
  });

  test('is read from a terminal link’s own copy even when its shown copy is cut by a cursor move', () => {
    const [head, tail] = [url.slice(0, 60), url.slice(60)];
    expect(authorizeUrlIn(`Visit:\r\n  \u001b]8;;${url}\u001b\\${head}\u001b[5;61H${tail}\u001b]8;;\u001b\\\r\n`, origin)).toBe(url);
  });
});

describe('answering a printed sign-in', () => {
  test('types the answer at the CLI’s prompt in the terminal Onlook holds, once', async () => {
    const typed: string[] = [];
    const asked: string[] = [];
    const auth = {
      completeDirect: (url: string, _origin: string, type?: (answer: string) => void) => {
        asked.push(url);
        type?.('http://127.0.0.1:5555/callback?code=c&state=s1');
        return Promise.resolve({ ok: true, delivered: 'terminal' as const });
      },
    };
    const watch = answerPrinted('codex', { url: 'http://127.0.0.1:47820/mcp', auth }, { write: (data) => typed.push(data) });
    const printed = 'Open:\r\nhttp://127.0.0.1:47820/authorize?client_id=x&state=s1\r\nCallback URL (input hidden): ';
    watch(printed);
    watch(`${printed}more`);
    await Promise.resolve();
    expect(asked).toEqual(['http://127.0.0.1:47820/authorize?client_id=x&state=s1']);
    expect(typed).toEqual(['http://127.0.0.1:5555/callback?code=c&state=s1\r']);
  });
});

describe('what the local server approved, as agent apps read it', () => {
  const approval = (clientId: string, label: string): Approval => ({ clientId, label, isSelfNamed: false, approvedAt: 1 });
  const auth = (approvals: Approval[]) => {
    const revoked: string[] = [];
    const expected: string[] = [];
    return {
      approvals: () => approvals.filter((item) => !revoked.includes(item.clientId)),
      revoke: (clientId: string) => {
        revoked.push(clientId);
        return true;
      },
      expectConnect: (clientId: string) => {
        expected.push(clientId);
      },
      revoked,
      expected,
    };
  };

  test('an app is approved through its own client, and revoking it revokes only that client', () => {
    const local = auth([approval(CLAUDE_CODE_CLIENT, 'Claude Code'), approval('local-abc', 'Zed')]);
    const signIns = localSignInsOf(local);
    expect([signIns.isApproved('claude-code'), signIns.isApproved('codex')]).toEqual([true, false]);
    signIns.revoke('claude-code');
    expect(local.revoked).toEqual([CLAUDE_CODE_CLIENT]);
    signIns.expectConnect('codex');
    expect(local.expected).toEqual([CODEX_CLIENT]);
  });

  test('Settings hears each approval with the app it belongs to, when it has a row', () => {
    expect(agentSignIns(auth([approval(CODEX_CLIENT, 'Codex'), { ...approval('local-abc', 'Zed'), isSelfNamed: true }]))).toEqual([
      { clientId: CODEX_CLIENT, name: 'Codex', isSelfNamed: false, approvedAt: 1, app: 'codex' },
      { clientId: 'local-abc', name: 'Zed', isSelfNamed: true, approvedAt: 1 },
    ]);
    expect(agentSignIns(undefined)).toEqual([]);
  });
});

describe('a local server that comes up with sign-ins already approved', () => {
  const server = { url: 'http://127.0.0.1:1/mcp', auth: { approvals: () => [{ clientId: CODEX_CLIENT, label: 'Codex', isSelfNamed: false, approvedAt: 1 }] } as unknown as LocalAuth };

  afterEach(async () => {
    onLocalSignInsChanged(() => undefined);
    await offerLocalStartup(Promise.resolve({ phase: 'disabled' }));
  });

  test('tells the start holds, which then read the approval', async () => {
    const heard: boolean[] = [];
    onLocalSignInsChanged(() => heard.push(hasLocalSignIns()));
    expect(hasLocalSignIns()).toBe(false);
    await offerLocalStartup(Promise.resolve({ phase: 'listening', server }));
    expect(heard).toEqual([true]);
  });

  test('ignores a superseded startup that finishes after a failure', async () => {
    const heard: boolean[] = [];
    onLocalSignInsChanged(() => heard.push(hasLocalSignIns()));
    const stale = Promise.withResolvers<{ phase: 'listening'; server: typeof server }>();
    const staleResult = offerLocalStartup(stale.promise);
    await offerLocalStartup(Promise.resolve({ phase: 'failed', failure: { port: 47820, reason: 'port-in-use' } }));
    stale.resolve({ phase: 'listening', server });
    await staleResult;
    expect(hasLocalSignIns()).toBe(false);
    expect(heard).toEqual([]);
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

  test('one that could not start says which kind of CLI it was', async () => {
    recordLinesForTesting();
    try {
      const book = signInBook(() => {}, { home: '' });
      const facts = { cli: 'store-app', cli_place: 'store-package', cli_type: 'exe', cli_package: '26.1212.5555.0' } as const;
      await book.start('codex', failedSignIn(Object.assign(new Error('spawn EPERM'), { code: 'EPERM' })), 'mcp add', undefined, undefined, facts);
      const line = peekLinesForTesting().find((item) => item.msg === 'agent app sign-in ended');
      expect(line).toMatchObject({ code: 127, ...facts });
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

  test('one Onlook answers that never prints its address is stopped early and heard as timed out', async () => {
    const ended: string[] = [];
    const book = signInBook((id, code, cause) => ended.push(`${id} ${String(code)} ${cause}`), { addressTimeoutMs: 50 });
    const child = spawn(process.execPath, ['-e', "process.stdout.write('Starting\\n'); setTimeout(() => {}, 10000)"], { stdio: ['ignore', 'pipe', 'pipe'] });
    expect(await book.start('claude-code', child, 'mcp login', undefined, (output) => output.includes('/authorize?'))).not.toBe(0);
    expect(ended).toEqual(['claude-code 1 timed-out']);
  });

  test('one that prints its address in time is left to finish', async () => {
    const ended: string[] = [];
    const book = signInBook((id, code, cause) => ended.push(`${id} ${String(code)} ${cause}`), { addressTimeoutMs: 1_000 });
    const child = spawn(process.execPath, ['-e', "process.stdout.write('/authorize?x\\n'); setTimeout(() => {}, 1_500)"], { stdio: ['ignore', 'pipe', 'pipe'] });
    expect(await book.start('claude-code', child, 'mcp login', undefined, (output) => output.includes('/authorize?'))).toBe(0);
    expect(ended).toEqual(['claude-code 0 exited']);
  });

  test('one that answers its stop by exiting cleanly is still not heard as signed in', async () => {
    const ended: string[] = [];
    const book = signInBook((id, code, cause) => ended.push(`${id} ${String(code)} ${cause}`), { timeoutMs: 50 });
    const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => process.exit(0)); process.stdout.write('ready'); setTimeout(() => {}, 10000);"], { stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise((resolve) => child.stdout?.once('data', resolve));
    expect(await book.start('claude-code', child, 'mcp login')).toBe(1);
    expect(ended).toEqual(['claude-code 1 timed-out']);
  });

  test('one whose terminal could not start is heard as ended, so its row can offer another way to sign in', async () => {
    const ended: string[] = [];
    const book = signInBook((id, code, cause) => ended.push(`${id} ${String(code)} ${cause}`));
    const run = book.start('claude-code', failedSignIn(new Error('conpty.dll not found')), 'mcp login', undefined, () => false);
    expect(ended).toEqual([]);
    expect(await run).toBe(127);
    expect(book.has('claude-code')).toBe(false);
    expect(ended).toEqual(['claude-code 127 exited']);
  });
});

describe('the sign-ins Onlook runs in a terminal of its own', () => {
  test('are both apps on macOS, only Claude Code on Windows, and none elsewhere or with the terminal switched off', () => {
    expect(terminalSignIns('darwin', false)).toEqual(['claude-code', 'codex']);
    expect(terminalSignIns('win32', false)).toEqual(['claude-code']);
    expect(terminalSignIns('linux', false)).toEqual([]);
    expect(terminalSignIns('darwin', true)).toEqual([]);
    expect(terminalSignIns('win32', true)).toEqual([]);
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
    expect(cliArgs('claude', ['mcp', 'logout', 'onlook'], false)).toEqual(['mcp', 'logout', 'onlook']);
  });

  test('on macOS every Codex call keeps its sign-ins in the file the ChatGPT app reads; elsewhere, and for Claude, calls are left as they are', () => {
    const fileStore = ['-c', 'mcp_oauth_credentials_store="file"'];
    for (const args of [['mcp', 'add', 'onlook', '--url', 'https://x'], ['mcp', 'login', 'onlook', '--no-browser'], ['mcp', 'get', 'onlook', '--json'], ['mcp', 'list', '--json'], ['mcp', 'logout', 'onlook'], ['mcp', 'remove', 'onlook']]) {
      expect(cliArgs('codex', args, false, 'darwin')).toEqual([...fileStore, ...args]);
      expect(cliArgs('codex', args, false, 'win32')).toEqual(args);
    }
    expect(cliArgs('claude', ['mcp', 'get', 'onlook'], false, 'darwin')).toEqual(['mcp', 'get', 'onlook']);
  });
});

describe('Claude Code inside Claude Desktop', () => {
  const homes: string[] = [];
  afterEach(() => {
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  });

  function install(home: string, version: string, copy: string, options: { verified: boolean; bin?: boolean }): string {
    const folder = join(home, 'Library', 'Application Support', 'Claude', 'claude-code', version, copy);
    const bin = join(folder, 'claude.app', 'Contents', 'MacOS', 'claude');
    mkdirSync(join(bin, '..'), { recursive: true });
    if (options.bin !== false) writeFileSync(bin, '');
    if (options.verified) writeFileSync(join(folder, '.verified'), '');
    return bin;
  }

  test('is the newest copy Claude Desktop finished installing, so a person with only Claude Desktop can connect its Code tab', () => {
    const home = mkdtempSync(join(tmpdir(), 'desktop-claude-'));
    homes.push(home);
    expect(desktopClaude(home)).toBeUndefined();
    install(home, '2.1.9', 'a1', { verified: true });
    const newest = install(home, '2.1.10', 'b2', { verified: true });
    install(home, '2.1.11', 'c3', { verified: false });
    install(home, '2.1.12', 'd4', { verified: true, bin: false });
    expect(desktopClaude(home)).toBe(newest);
  });
});

describe('agent apps installed outside the PATH on Windows', () => {
  const homes: string[] = [];
  afterEach(() => {
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  });

  function windowsHome() {
    const home = mkdtempSync(join(tmpdir(), 'windows-agent-apps-'));
    homes.push(home);
    return { home, appData: join(home, 'Roaming'), localAppData: join(home, 'Local') };
  }

  function file(path: string): string {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, '');
    return path;
  }

  test('Claude Code is the newest copy Claude Desktop finished installing, kept straight in its version folder', () => {
    const places = windowsHome();
    const root = join(places.appData, 'Claude', 'claude-code');
    expect(installedOffPath('claude', places, [], 'win32')).toBeUndefined();
    file(join(root, '2.1.5', 'claude.exe'));
    file(join(root, '2.1.5', '.verified'));
    file(join(root, '2.1.10', 'claude.exe'));
    file(join(root, '2.1.10', '.verified'));
    file(join(root, '2.1.11', 'claude.exe'));
    expect(installedOffPath('claude', places, [], 'win32')).toBe(join(root, '2.1.10', 'claude.exe'));
  });

  test('Codex is found where its own installer links it, or in its copy under the Codex home', () => {
    const places = windowsHome();
    expect(installedOffPath('codex', places, [], 'win32')).toBeUndefined();
    const standalone = file(join(places.home, '.codex', 'packages', 'standalone', 'current', 'bin', 'codex.exe'));
    expect(installedOffPath('codex', places, [], 'win32')).toBe(standalone);
    const linked = file(join(places.localAppData, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'));
    expect(installedOffPath('codex', places, [], 'win32')).toBe(linked);
  });

  test('Antigravity’s CLI is found in the folder its installer may leave off the Path', () => {
    const places = windowsHome();
    expect(installedOffPath('agy', places, [], 'win32')).toBeUndefined();
    const agy = file(join(places.localAppData, 'agy', 'bin', 'agy.exe'));
    expect(installedOffPath('agy', places, [], 'win32')).toBe(agy);
    expect(installedOffPath('agy', places, [], 'darwin')).toBeUndefined();
  });

  test('macOS keeps looking only in Claude Desktop and the ChatGPT app, never in the Windows folders', () => {
    const places = windowsHome();
    file(join(places.appData, 'Claude', 'claude-code', '2.1.5', 'claude.exe'));
    file(join(places.appData, 'Claude', 'claude-code', '2.1.5', '.verified'));
    file(join(places.localAppData, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'));
    expect(installedOffPath('claude', places, [], 'darwin')).toBeUndefined();
    expect(installedOffPath('codex', places, [], 'darwin')).toBeUndefined();
    const apps = join(places.home, 'Applications');
    const chatgpt = file(join(apps, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'bin', 'codex'));
    expect(installedOffPath('codex', places, [apps], 'darwin')).toBe(chatgpt);
    expect(installedOffPath('codex', places, [apps], 'win32')).toBe(join(places.localAppData, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'));
  });

  test('Windows’ own app-data folders are read from the environment there, and nowhere else', () => {
    const before = process.env['STUDIO_AGENT_APPS_HOME'];
    delete process.env['STUDIO_AGENT_APPS_HOME'];
    try {
      const env = { APPDATA: 'D:\\Roaming', LOCALAPPDATA: 'D:\\Local', PATH: '' };
      expect(placesFor(env, 'win32')).toMatchObject({ appData: 'D:\\Roaming', localAppData: 'D:\\Local' });
      const mac = placesFor(env, 'darwin');
      expect('appData' in mac || 'localAppData' in mac).toBe(false);
    } finally {
      if (before !== undefined) process.env['STUDIO_AGENT_APPS_HOME'] = before;
    }
  });
});

describe('agent apps a Windows host finds through the registry', () => {
  const homes: string[] = [];
  afterEach(() => {
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  });

  function exe(path: string): string {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, '');
    chmodSync(path, 0o755);
    return path;
  }

  test('Codex from the Store app is used only when neither the PATH nor its own installer has one', () => {
    const home = mkdtempSync(join(tmpdir(), 'windows-host-'));
    homes.push(home);
    const places = { home, appData: join(home, 'Roaming'), localAppData: join(home, 'Local') };
    const installs = { codex: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0.0.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe' };
    expect(findAgentCli('codex', { PATH: '' }, places, [], installs, 'win32')).toBe(installs.codex);
    const vendor = exe(join(places.localAppData, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'));
    expect(findAgentCli('codex', { PATH: '' }, places, [], installs, 'win32')).toBe(vendor);
    const onPath = exe(join(home, 'npm', 'codex.exe'));
    expect(findAgentCli('codex', { PATH: join(home, 'npm') }, places, [], installs, 'win32')).toBe(onPath);
    expect(findAgentCli('claude', { PATH: '' }, places, [], installs, 'win32')).toBeUndefined();
  });

  test('the Antigravity app counts as installed when the registry names it, and Applications folders count elsewhere', () => {
    const home = mkdtempSync(join(tmpdir(), 'windows-host-'));
    homes.push(home);
    mkdirSync(join(home, 'Antigravity.app'));
    expect(hasAgentApp('Antigravity.app', [home], { antigravity: 'C:\\Programs\\antigravity\\Antigravity.exe' })).toBe(true);
    expect(hasAgentApp('Antigravity.app', [home], {})).toBe(false);
    expect(hasAgentApp('Antigravity.app', [home], undefined)).toBe(true);
  });

  test('the Path and the installed apps are read side by side, and not at all off Windows', async () => {
    const started: string[] = [];
    const held = Promise.withResolvers<void>();
    const reads = {
      userEnv: () => Promise.resolve({ PATH: 'C:\\launch' }),
      withCurrentPath: async (env: Record<string, string>) => { started.push('path'); await held.promise; return { ...env, PATH: 'C:\\launch;C:\\fresh' }; },
      installs: async () => { started.push('installs'); await held.promise; return { antigravity: 'C:\\a\\Antigravity.exe' }; },
    };
    const reading = hostEnvironment('win32', false, reads);
    await Promise.resolve();
    await Promise.resolve();
    expect(started.sort()).toEqual(['installs', 'path']);
    held.resolve();
    expect(await reading).toEqual({ env: { PATH: 'C:\\launch;C:\\fresh' }, installs: { antigravity: 'C:\\a\\Antigravity.exe' } });
    started.length = 0;
    expect(await hostEnvironment('win32', true, reads)).toEqual({ env: { PATH: 'C:\\launch;C:\\fresh' }, installs: undefined });
    expect(started).toEqual(['path']);
    started.length = 0;
    for (const platform of ['darwin', 'linux'] as const) expect(await hostEnvironment(platform, false, reads)).toEqual({ env: { PATH: 'C:\\launch' }, installs: undefined });
    expect(started).toEqual([]);
  });
});

describe('what the log says about the CLI Onlook ran', () => {
  const places = { home: 'C:\\Users\\Ana', appData: 'C:\\Users\\Ana\\AppData\\Roaming', localAppData: 'C:\\Users\\Ana\\AppData\\Local' };
  const env = { ProgramFiles: 'C:\\Program Files' };

  test('names the Codex Store app and its package version, and no path', () => {
    const facts = agentCliFacts({ path: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1212.5555.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe', source: 'store-app' }, places, env, 'win32');
    expect(facts).toStrictEqual({ cli: 'store-app', cli_place: 'store-package', cli_type: 'exe', cli_package: '26.1212.5555.0' });
    expect(JSON.stringify(facts)).not.toContain('Ana');
  });

  test('tells a Store alias, an npm shim, a vendor install and a home folder apart, whatever the case of the path', () => {
    const at = (path: string, source: 'path' | 'installer' = 'path') => agentCliFacts({ path, source }, places, env, 'win32');
    expect(at('c:\\users\\ana\\appdata\\local\\Microsoft\\WindowsApps\\codex.exe').cli_place).toBe('store-alias');
    expect(at('C:\\Users\\Ana\\AppData\\Roaming\\npm\\claude.cmd')).toStrictEqual({ cli: 'path', cli_place: 'app-data', cli_type: 'cmd' });
    expect(at('C:\\Users\\Ana\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe', 'installer').cli_place).toBe('local-app-data');
    expect(at('C:\\Users\\Ana\\.local\\bin\\claude.exe').cli_place).toBe('home');
    expect(at('C:\\Program Files\\nodejs\\codex.cmd').cli_place).toBe('program-files');
    expect(at('D:\\tools\\claude').cli_type).toBe('none');
  });

  test('on macOS tells a desktop app copy from a home folder and a system folder', () => {
    const mac = { home: '/Users/ana' };
    expect(agentCliFacts({ path: '/Users/ana/Library/Application Support/Claude/claude-code/2.1.10/a/claude.app/Contents/MacOS/claude', source: 'desktop-app' }, mac, {}, 'darwin')).toStrictEqual({ cli: 'desktop-app', cli_place: 'home', cli_type: 'none' });
    expect(agentCliFacts({ path: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex', source: 'desktop-app' }, mac, {}, 'darwin').cli_place).toBe('applications');
    expect(agentCliFacts({ path: '/opt/homebrew/bin/claude', source: 'path' }, mac, {}, 'darwin').cli_place).toBe('system');
  });

  test('says which kind of install it found the CLI in', () => {
    const home = mkdtempSync(join(tmpdir(), 'cli-source-'));
    try {
      const local = { home, appData: join(home, 'Roaming'), localAppData: join(home, 'Local') };
      const installs = { codex: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0.0.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe' };
      expect(locateAgentCli('codex', { PATH: '' }, local, [], installs, 'win32')).toStrictEqual({ path: installs.codex, source: 'store-app' });
      const vendor = join(local.localAppData, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe');
      mkdirSync(join(vendor, '..'), { recursive: true });
      writeFileSync(vendor, '');
      expect(locateAgentCli('codex', { PATH: '' }, local, [], installs, 'win32')?.source).toBe('installer');
      const onPath = join(home, 'bin', 'codex.exe');
      mkdirSync(join(onPath, '..'), { recursive: true });
      writeFileSync(onPath, '');
      chmodSync(onPath, 0o755);
      expect(locateAgentCli('codex', { PATH: join(home, 'bin') }, local, [], installs, 'win32')?.source).toBe('path');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('which CLI Onlook starts', () => {
  test('only Windows refusing the file marks a CLI as one not to start again', () => {
    expect(['EPERM', 'EACCES', 'UNKNOWN'].map(isRefusedStart)).toEqual([true, true, true]);
    expect(['ENOENT', 'ESRCH', 'EBUSY', undefined].map(isRefusedStart)).toEqual([false, false, false, false]);
  });

  test('the copy inside the Codex Store app, as any other, until it fails to start', () => {
    const store = { path: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0.0.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe', source: 'store-app' } as const;
    const onPath = { path: 'C:\\tools\\codex.exe', source: 'path' } as const;
    expect(canRunAgentCli(store, new Set())).toBe(true);
    expect(canRunAgentCli(store, new Set([store.path]))).toBe(false);
    expect(canRunAgentCli(onPath, new Set())).toBe(true);
    expect(canRunAgentCli(onPath, new Set([onPath.path]))).toBe(false);
    expect(canRunAgentCli(undefined, new Set())).toBe(false);
  });
});
