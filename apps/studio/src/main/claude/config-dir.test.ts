import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { claudeConfigLocation, installClaudeConfigPlace, pinClaudeConfigDirForHost, resetClaudeConfigPlaceForTests } from './config-dir.js';
import { pinClaudeConfigDir } from './env.js';
import { stateRoot } from '../state/root.js';
import { type Env, resetUserEnvForTests, userEnv } from '../env/shell-env.js';
import { HOME_CLAUDE_CONFIG, HOME_CLAUDE_SETTINGS, writeHomeClaudeSetup } from './test-support.js';

const keys = ['HOME', 'USERPROFILE', 'STUDIO_STATE_ROOT', 'CLAUDE_CONFIG_DIR'] as const;
const saved = new Map<string, string | undefined>();
let root: string;
let home: string;
let onlook: string;

/** The next launch of the same install: the in-process choice is gone, the recorded one is not. */
function relaunch(): void {
  resetClaudeConfigPlaceForTests();
}

beforeEach(() => {
  for (const key of keys) saved.set(key, process.env[key]);
  root = mkdtempSync(join(tmpdir(), 'studio-claude-config-dir-'));
  home = join(root, 'home');
  onlook = join(root, 'onlook');
  mkdirSync(home);
  process.env['HOME'] = home;
  process.env['USERPROFILE'] = home;
  process.env['STUDIO_STATE_ROOT'] = onlook;
  delete process.env['CLAUDE_CONFIG_DIR'];
  resetClaudeConfigPlaceForTests();
});

afterEach(() => {
  resetUserEnvForTests();
  resetClaudeConfigPlaceForTests();
  for (const key of keys) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

for (const place of ['home', 'onlook'] as const) {
  test.each(['process', 'shell', 'both'] as const)(`an outside directory survives repeated host pins and relaunch over ${place} from %s`, async (source) => {
    if (place === 'home') writeHomeClaudeSetup(home);
    const outside = join(root, 'custom-claude');
    const shell: Env = source === 'process' ? { PATH: '/usr/bin' } : { PATH: '/usr/bin', CLAUDE_CONFIG_DIR: outside };
    resetUserEnvForTests(async () => shell);
    await userEnv();
    if (source !== 'shell') process.env['CLAUDE_CONFIG_DIR'] = outside;

    for (const launch of ['first', 'relaunch'] as const) {
      if (launch === 'relaunch') {
        relaunch();
        if (source === 'shell') delete process.env['CLAUDE_CONFIG_DIR'];
      }
      for (let turn = 0; turn < 4; turn += 1) {
        pinClaudeConfigDirForHost();
        expect(process.env['CLAUDE_CONFIG_DIR']).toBe(outside);
        expect(claudeConfigLocation(shell)).toEqual({ place: 'override', dir: outside });
        expect(pinClaudeConfigDir(shell)['CLAUDE_CONFIG_DIR']).toBe(outside);
      }
    }
    expect(existsSync(join(onlook, 'claude-config-location.json'))).toBe(false);
    expect(existsSync(join(onlook, 'claude'))).toBe(false);
  });
}

test('an install that already has a Claude setup keeps using it, unchanged and uncopied', () => {
  writeHomeClaudeSetup(home);

  expect(installClaudeConfigPlace()).toBe('home');
  expect(claudeConfigLocation()).toEqual({ place: 'home' });
  // No directory named: the CLI resolves the one its sign-in is keyed to, as it did before.
  expect(pinClaudeConfigDir({ PATH: '/usr/bin' })).toEqual({ PATH: '/usr/bin' });
  pinClaudeConfigDirForHost();
  expect(process.env['CLAUDE_CONFIG_DIR']).toBeUndefined();

  expect(readFileSync(join(home, '.claude.json'), 'utf8')).toBe(HOME_CLAUDE_CONFIG);
  expect(readFileSync(join(home, '.claude', 'settings.json'), 'utf8')).toBe(HOME_CLAUDE_SETTINGS);
  expect(readdirSync(home).sort()).toEqual(['.claude', '.claude.json']);
  expect(existsSync(join(onlook, 'claude'))).toBe(false);
});

test('an install with no Claude setup gets one inside Onlook and nothing in the home directory', () => {
  expect(installClaudeConfigPlace()).toBe('onlook');
  expect(claudeConfigLocation()).toEqual({ place: 'onlook', dir: join(onlook, 'claude') });
  expect(pinClaudeConfigDir({ PATH: '/usr/bin' })).toEqual({ PATH: '/usr/bin', CLAUDE_CONFIG_DIR: join(onlook, 'claude') });
  pinClaudeConfigDirForHost();
  expect(process.env['CLAUDE_CONFIG_DIR']).toBe(join(onlook, 'claude'));
  expect(readdirSync(home)).toEqual([]);
});

test('the choice holds across launches, so a setup appearing or going later moves nothing', () => {
  expect(installClaudeConfigPlace()).toBe('onlook');

  relaunch();
  writeHomeClaudeSetup(home);
  expect(installClaudeConfigPlace()).toBe('onlook');

  rmSync(join(onlook, 'claude-config-location.json'));
  resetClaudeConfigPlaceForTests();
  expect(installClaudeConfigPlace()).toBe('home');

  relaunch();
  rmSync(join(home, '.claude'), { recursive: true });
  rmSync(join(home, '.claude.json'));
  expect(installClaudeConfigPlace()).toBe('home');
});

test('a recorded choice that cannot be read is retaken from the directories that exist', () => {
  writeHomeClaudeSetup(home);
  mkdirSync(join(onlook, 'claude'), { recursive: true });
  writeFileSync(join(onlook, 'claude-config-location.json'), 'not json');

  // Onlook's own directory outranks the home setup: it is where an earlier launch signed in.
  expect(installClaudeConfigPlace()).toBe('onlook');
});

test('a Claude setup the login shell points at is kept, not replaced', () => {
  const own = join(root, 'elsewhere', 'claude');

  // The captured login-shell environment names it, so that is where this person's sign-in lives.
  expect(claudeConfigLocation({ PATH: '/usr/bin', CLAUDE_CONFIG_DIR: own })).toEqual({ place: 'override', dir: own });
  expect(pinClaudeConfigDir({ PATH: '/usr/bin', CLAUDE_CONFIG_DIR: own })).toEqual({ PATH: '/usr/bin', CLAUDE_CONFIG_DIR: own });

  // Onlook's own pin is not a setup the person chose, so it never hides one that is.
  pinClaudeConfigDirForHost();
  expect(process.env['CLAUDE_CONFIG_DIR']).toBe(join(onlook, 'claude'));
  expect(pinClaudeConfigDir({ PATH: '/usr/bin', CLAUDE_CONFIG_DIR: own })).toEqual({ PATH: '/usr/bin', CLAUDE_CONFIG_DIR: own });
});

test('the directory Onlook pinned is never read back as one the person chose', () => {
  pinClaudeConfigDirForHost();
  expect(process.env['CLAUDE_CONFIG_DIR']).toBe(join(onlook, 'claude'));

  // The login-shell capture inherits Onlook's own pin, so both readers see it where a chosen directory would be.
  expect(claudeConfigLocation()).toEqual({ place: 'onlook', dir: join(onlook, 'claude') });
  expect(claudeConfigLocation({ PATH: '/usr/bin', CLAUDE_CONFIG_DIR: join(onlook, 'claude') })).toEqual({
    place: 'onlook',
    dir: join(onlook, 'claude'),
  });
});

test('a record from a newer Onlook is honoured rather than retaken or overwritten', () => {
  writeHomeClaudeSetup(home);
  mkdirSync(onlook, { recursive: true });
  const record = join(onlook, 'claude-config-location.json');
  const future = `${JSON.stringify({ version: 99, data: { place: 'onlook', mode: 'something later' } }, null, 2)}\n`;
  writeFileSync(record, future);

  expect(installClaudeConfigPlace()).toBe('onlook');
  expect(readFileSync(record, 'utf8')).toBe(future);
});

test('a forced first run writes no record into the profile it is pretending not to have', () => {
  const firstRun = process.env['STUDIO_FIRST_RUN'];
  try {
    process.env['STUDIO_FIRST_RUN'] = '1';
    delete process.env['STUDIO_STATE_ROOT'];

    installClaudeConfigPlace();

    expect(existsSync(join(stateRoot(), 'claude-config-location.json'))).toBe(false);
  } finally {
    if (firstRun === undefined) delete process.env['STUDIO_FIRST_RUN'];
    else process.env['STUDIO_FIRST_RUN'] = firstRun;
    process.env['STUDIO_STATE_ROOT'] = onlook;
  }
});

test('an explicit configuration directory outranks the choice either way', () => {
  writeHomeClaudeSetup(home);

  expect(claudeConfigLocation({ CLAUDE_CONFIG_DIR: '/scratch/claude-config' })).toEqual({ place: 'override', dir: '/scratch/claude-config' });
  expect(pinClaudeConfigDir({ PATH: '/usr/bin', CLAUDE_CONFIG_DIR: join(home, '.claude') }, { CLAUDE_CONFIG_DIR: '/scratch/claude-config' })).toEqual({
    PATH: '/usr/bin',
    CLAUDE_CONFIG_DIR: '/scratch/claude-config',
  });
  // Asked for over an override, the install's own choice is still unrecorded.
  expect(existsSync(join(onlook, 'claude-config-location.json'))).toBe(false);
});
