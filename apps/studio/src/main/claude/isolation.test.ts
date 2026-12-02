import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { AgentHost } from '../agent-host/index.js';
import { claudeBinaryPath } from '../agent-host/cli-path.js';
import { pinClaudeConfigDirForHost, resetClaudeConfigPlaceForTests } from './config-dir.js';
import { pinClaudeConfigDir } from './env.js';
import { HOME_CLAUDE_CONFIG, HOME_CLAUDE_SETTINGS, writeHomeClaudeSetup } from './test-support.js';
import { planSession, rememberSession, resetSessionsCache } from '../agent-host/sessions.js';
import { cancelClaudeLoginForQuit, checkClaudeSetup, registerClaudeHost } from './index.js';

const keys = ['HOME', 'USERPROFILE', 'STUDIO_STATE_ROOT', 'STUDIO_FIRST_RUN', 'STUDIO_HARNESS', 'CLAUDE_CONFIG_DIR'] as const;
const saved = new Map<string, string | undefined>();
let root: string;
let home: string;

beforeEach(() => {
  for (const key of keys) saved.set(key, process.env[key]);
  root = mkdtempSync(join(tmpdir(), 'studio-claude-isolation-'));
  home = join(root, 'home');
  mkdirSync(home);
  process.env['HOME'] = home;
  process.env['USERPROFILE'] = home;
  process.env['STUDIO_STATE_ROOT'] = join(root, 'onlook');
  process.env['STUDIO_FIRST_RUN'] = '1';
  delete process.env['STUDIO_HARNESS'];
  delete process.env['CLAUDE_CONFIG_DIR'];
  resetClaudeConfigPlaceForTests();
  resetSessionsCache();
});


afterEach(() => {
  cancelClaudeLoginForQuit();
  for (const key of keys) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test('signed-out agent host registration, passive reads and quit leave a clean home untouched', async () => {
  let starts = 0;
  pinClaudeConfigDirForHost();
  registerClaudeHost({ env: async () => { starts += 1; throw new Error('unexpected agent startup'); }, browsers: () => [] });
  const agent = new AgentHost(false);
  expect((await checkClaudeSetup()).status).toBe('idle');
  expect((await agent.probe()).status).toBe('unknown');
  await agent.dispose();
  cancelClaudeLoginForQuit();
  expect(starts).toBe(0);
  expect(readdirSync(home)).toEqual([]);
});

test('Claude session metadata and child processes share the Onlook configuration directory', async () => {
  pinClaudeConfigDirForHost();
  const project = join(root, 'project');
  mkdirSync(project);
  const cwd = realpathSync(project);
  const sessionId = 'abcd1234-1234-4567-890a-1234567890ab';
  const directory = join(root, 'onlook', 'claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${sessionId}.jsonl`), `${JSON.stringify({
    type: 'user', uuid: '12345678-1234-4567-890a-1234567890ab', sessionId, cwd,
    timestamp: new Date().toISOString(), parentUuid: null,
    message: { role: 'user', content: 'Design a sample page' },
  })}\n`);
  rememberSession(cwd, sessionId);
  expect(await planSession(cwd)).toEqual({ kind: 'resume', sessionId });
  expect(process.env['CLAUDE_CONFIG_DIR']).toBe(join(root, 'onlook', 'claude'));
  expect(pinClaudeConfigDir({})['CLAUDE_CONFIG_DIR']).toBe(join(root, 'onlook', 'claude'));
  expect(readdirSync(home)).toEqual([]);
});

test('signed-out agent host registration, passive reads and quit leave an existing Claude setup untouched', async () => {
  writeHomeClaudeSetup(home);
  let starts = 0;
  pinClaudeConfigDirForHost();
  registerClaudeHost({ env: async () => { starts += 1; throw new Error('unexpected agent startup'); }, browsers: () => [] });
  const agent = new AgentHost(false);
  expect((await checkClaudeSetup()).status).toBe('idle');
  expect((await agent.probe()).status).toBe('unknown');
  await agent.dispose();
  cancelClaudeLoginForQuit();
  expect(starts).toBe(0);
  expect(readFileSync(join(home, '.claude.json'), 'utf8')).toBe(HOME_CLAUDE_CONFIG);
  expect(readFileSync(join(home, '.claude', 'settings.json'), 'utf8')).toBe(HOME_CLAUDE_SETTINGS);
  expect(readdirSync(home).sort()).toEqual(['.claude', '.claude.json']);
});

test('the bundled Claude CLI writes only Onlook state and leaves the home directory empty', () => {
  const personal = join(home, '.claude');
  const bin = claudeBinaryPath();
  expect(bin).toBeDefined();
  const env = pinClaudeConfigDir({
    HOME: home,
    USERPROFILE: home,
    PATH: process.env['PATH'] ?? '',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
  }, {});
  const result = spawnSync(bin!, ['auth', 'status', '--json'], { cwd: root, env, encoding: 'utf8', timeout: 20_000 });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout).loggedIn).toBe(false);
  expect(env['CLAUDE_CONFIG_DIR']).toBe(join(root, 'onlook', 'claude'));
  expect(existsSync(env['CLAUDE_CONFIG_DIR']!)).toBe(true);
  expect(existsSync(personal)).toBe(false);
  expect(readdirSync(home)).toEqual([]);
}, 25_000);
