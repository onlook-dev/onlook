import { afterEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentAppId } from '@studio/events';
import { appFolders, childEnv, cliArgs, placesFor, scratchClaude, signInBook, signInCommand } from './agent-app-host.js';

describe('a sign-in that needs a terminal', () => {
  test('runs under script on macOS, so the CLI gets one with nobody typing into it', () => {
    expect(signInCommand('/bin/claude', ['mcp', 'login', 'onlook'], true, 'darwin')).toEqual(['/usr/bin/script', ['-q', '/dev/null', '/bin/claude', 'mcp', 'login', 'onlook']]);
  });

  test('runs as itself where it needs none, or where script is not macOS’s', () => {
    expect(signInCommand('/bin/codex', ['mcp', 'login', 'onlook'], false, 'darwin')).toEqual(['/bin/codex', ['mcp', 'login', 'onlook']]);
    expect(signInCommand('/bin/claude', ['mcp', 'login', 'onlook'], true, 'win32')).toEqual(['/bin/claude', ['mcp', 'login', 'onlook']]);
  });
});

describe('the sign-ins Onlook started', () => {
  test('one that could not start is no longer running, and is heard as ended', async () => {
    const ended: AgentAppId[] = [];
    const book = signInBook((id) => ended.push(id));
    const code = await book.start('codex', spawn(join(tmpdir(), 'no-such-cli-for-agent-apps'), [], { stdio: 'ignore' }), 'mcp add');
    expect(code).toBe(127);
    expect(book.has('codex')).toBe(false);
    expect(ended).toEqual(['codex']);
  });

  test('one that exits on its own is heard as ended; one stopped is not', async () => {
    const ended: AgentAppId[] = [];
    const book = signInBook((id) => ended.push(id));
    expect(await book.start('claude-code', spawn(process.execPath, ['-e', ''], { stdio: 'ignore' }), 'mcp login')).toBe(0);
    const stopped = book.start('codex', spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'ignore' }), 'mcp login');
    expect(book.has('codex')).toBe(true);
    book.stop('codex');
    await stopped;
    expect(book.has('codex')).toBe(false);
    expect(ended).toEqual(['claude-code']);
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
