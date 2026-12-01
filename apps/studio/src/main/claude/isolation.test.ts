import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { AgentHost } from '../agent-host/index.js';
import { claudeBinaryPath } from '../agent-host/cli-path.js';
import { pinClaudeConfigDir } from './env.js';
import { cancelClaudeLoginForQuit, checkClaudeSetup, registerClaudeHost } from './index.js';

const keys = ['HOME', 'STUDIO_STATE_ROOT', 'STUDIO_FIRST_RUN', 'STUDIO_HARNESS'] as const;
const saved = new Map<string, string | undefined>();
let root: string;
let home: string;

beforeEach(() => {
  for (const key of keys) saved.set(key, process.env[key]);
  root = mkdtempSync(join(tmpdir(), 'studio-claude-isolation-'));
  home = join(root, 'home');
  mkdirSync(home);
  process.env['HOME'] = home;
  process.env['STUDIO_STATE_ROOT'] = join(root, 'onlook');
  process.env['STUDIO_FIRST_RUN'] = '1';
  delete process.env['STUDIO_HARNESS'];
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
  registerClaudeHost({ env: async () => { starts += 1; throw new Error('unexpected agent startup'); }, browsers: () => [] });
  const agent = new AgentHost(false);
  expect((await checkClaudeSetup()).status).toBe('idle');
  expect((await agent.probe()).status).toBe('unknown');
  await agent.dispose();
  cancelClaudeLoginForQuit();
  expect(starts).toBe(0);
  expect(readdirSync(home)).toEqual([]);
});

test('the bundled Claude CLI writes only Onlook state and leaves an existing Claude setup untouched', () => {
  const personal = join(home, '.claude');
  mkdirSync(personal);
  const config = '{"personal":"unchanged"}\n';
  const settings = '{"permissions":{"deny":[]}}\n';
  writeFileSync(join(home, '.claude.json'), config);
  writeFileSync(join(personal, 'settings.json'), settings);
  const bin = claudeBinaryPath();
  expect(bin).toBeDefined();
  const env = pinClaudeConfigDir({
    HOME: home,
    USERPROFILE: home,
    PATH: process.env['PATH'] ?? '',
    CLAUDE_CONFIG_DIR: personal,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
  }, {});
  const result = spawnSync(bin!, ['auth', 'status', '--json'], { cwd: root, env, encoding: 'utf8', timeout: 20_000 });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout).loggedIn).toBe(false);
  expect(env['CLAUDE_CONFIG_DIR']).toBe(join(root, 'onlook', 'claude'));
  expect(existsSync(env['CLAUDE_CONFIG_DIR']!)).toBe(true);
  expect(readFileSync(join(home, '.claude.json'), 'utf8')).toBe(config);
  expect(readFileSync(join(personal, 'settings.json'), 'utf8')).toBe(settings);
  expect(readdirSync(home).sort()).toEqual(['.claude', '.claude.json']);
  expect(readdirSync(personal)).toEqual(['settings.json']);
}, 25_000);
