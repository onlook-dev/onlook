import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ipcMain } from 'electron';
import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { IPC_INVOKE, type AgentConnection, type ClaudeSetupState } from '@studio/events';

// A build that signs people in: a source build has no sign-in to be outside of.
mock.module('@onlook/cloud-provider', () => ({ identity: { enabled: () => true } }));
mock.module('../cloud/index.js', () => ({
  githubBackend: () => undefined,
  onAccountSessionChanged: () => () => {},
}));

const { noteOnlookSession } = await import('../cloud/access.js');
const { completeOnboarding, resetOnboardingCache } = await import('../onboarding/state.js');
const { resetIdentityCache, writeIdentity } = await import('../identity/store.js');
const { resetSettingsCache } = await import('../settings/state.js');
const { cancelClaudeLoginForQuit, checkClaudeSetup, registerClaudeHost } = await import('../claude/index.js');
const { resetClaudeConfigPlaceForTests } = await import('../claude/config-dir.js');
const { HOME_CLAUDE_CONFIG, writeHomeClaudeSetup } = await import('../claude/test-support.js');
const { setViewSource } = await import('../window/host.js');
const { disposeAgentHost, registerAgentHost } = await import('./index.js');
const { agentLaunchChecks } = await import('./launch-checks.js');
type LaunchChecks = ReturnType<typeof agentLaunchChecks>;

const invokes = new Map<string, Parameters<typeof ipcMain.handle>[1]>();
const registrations = spyOn(ipcMain, 'handle').mockImplementation((channel, listener) => {
  invokes.set(channel, listener);
});
const tab = Object.assign(new EventEmitter(), { id: 71, mainFrame: {}, isDestroyed: () => false, send: () => undefined }) as unknown as Electron.WebContents;
const event = { sender: tab, senderFrame: tab.mainFrame } as Electron.IpcMainInvokeEvent;

const keys = ['HOME', 'USERPROFILE', 'STUDIO_STATE_ROOT', 'STUDIO_FIRST_RUN', 'STUDIO_ONBOARDING', 'STUDIO_HARNESS', 'STUDIO_AGENT_PROBE', 'CLAUDE_CONFIG_DIR'] as const;
const saved = new Map<string, string | undefined>();
let home: string;
let claudeReads: number;
/** One entry per Codex pre-check, holding the Claude reads it followed. */
let codexChecks: number[];

/** What the renderer asks for at launch, through the channels main registers. */
const probeAtLaunch = (): Promise<AgentConnection> =>
  invokes.get(IPC_INVOKE.agentProbe)!(event, {}) as Promise<AgentConnection>;
const claudeStatusAtLaunch = (): Promise<ClaudeSetupState> =>
  invokes.get(IPC_INVOKE.claudeStatus)!(event, {}) as Promise<ClaudeSetupState>;

/**
 * The hosts and the launch checks `main/index.ts` wires. Codex is counted rather than registered:
 * its own pre-check reaches for an installation, which a unit test must not acquire.
 */
function launch(): LaunchChecks {
  registerClaudeHost({
    env: () => {
      claudeReads += 1;
      return Promise.reject(new Error('the Claude CLI was started at launch'));
    },
    bin: () => {
      claudeReads += 1;
      return undefined;
    },
    browsers: () => [],
  });
  const host = registerAgentHost({ isDev: false });
  return agentLaunchChecks({
    probe: () => host.probe(),
    checkClaude: () => checkClaudeSetup({ fresh: true, cause: 'boot' }),
    checkCodex: () => {
      codexChecks.push(claudeReads);
      return Promise.resolve();
    },
  });
}

beforeEach(() => {
  for (const key of keys) saved.set(key, process.env[key]);
  const root = mkdtempSync(join(tmpdir(), 'studio-signed-out-startup-'));
  home = join(root, 'home');
  mkdirSync(home);
  process.env['HOME'] = home;
  process.env['USERPROFILE'] = home;
  process.env['STUDIO_STATE_ROOT'] = join(root, 'onlook');
  // A verdict without a child: a probe that runs at all is then the only thing that can answer `ok`.
  process.env['STUDIO_AGENT_PROBE'] = 'ok';
  for (const key of ['STUDIO_FIRST_RUN', 'STUDIO_ONBOARDING', 'STUDIO_HARNESS', 'CLAUDE_CONFIG_DIR']) delete process.env[key];
  claudeReads = 0;
  codexChecks = [];
  invokes.clear();
  resetClaudeConfigPlaceForTests();
  resetOnboardingCache();
  resetSettingsCache();
  resetIdentityCache();
  setViewSource({ active: () => tab, all: () => [tab] });
  // The install chose Claude on an earlier launch, so nothing here is a first run.
  completeOnboarding({ harness: 'claude' });
});

afterEach(async () => {
  await disposeAgentHost();
  cancelClaudeLoginForQuit();
  setViewSource(undefined);
  noteOnlookSession('signed-out');
  for (const key of keys) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

afterAll(() => {
  registrations.mockRestore();
});

/** The record a build that signs people in has once they have. */
function signIn(): void {
  noteOnlookSession('signed-in');
  writeIdentity({ email: 'someone@example.test', source: 'provider', subject: 'account-1' });
}

test('an onboarded install launching signed out starts no agent for its own checks, its passive reads or its quit', async () => {
  noteOnlookSession('signed-out');
  const checks = launch();

  await checks.note();
  expect((await claudeStatusAtLaunch()).status).toBe('idle');
  expect((await probeAtLaunch()).status).toBe('unknown');
  expect((await probeAtLaunch()).status).toBe('unknown');

  checks.stop();
  await disposeAgentHost();
  expect(claudeReads).toBe(0);
  expect(codexChecks).toEqual([]);
  expect(readdirSync(home)).toEqual([]);
});

test('an onboarded install that already has a Claude setup starts nothing while signed out either', async () => {
  writeHomeClaudeSetup(home);
  noteOnlookSession('signed-out');
  const checks = launch();

  await checks.note();
  expect((await claudeStatusAtLaunch()).status).toBe('idle');
  expect((await probeAtLaunch()).status).toBe('unknown');

  checks.stop();
  await disposeAgentHost();
  expect(claudeReads).toBe(0);
  expect(readFileSync(join(home, '.claude.json'), 'utf8')).toBe(HOME_CLAUDE_CONFIG);
  expect(readdirSync(home).sort()).toEqual(['.claude', '.claude.json']);
  expect(readdirSync(join(home, '.claude'))).toEqual(['settings.json']);
});

test('a launch that signs in afterwards runs its checks then, in order, and only once', async () => {
  noteOnlookSession('signed-out');
  const checks = launch();

  await checks.note();
  expect(claudeReads).toBe(0);
  expect((await probeAtLaunch()).status).toBe('unknown');

  signIn();
  await checks.note();

  expect(claudeReads).toBe(1);
  expect((await probeAtLaunch()).status).toBe('ok');
  // Codex follows Claude: the entry records the Claude reads behind it.
  expect(codexChecks).toEqual([1]);

  await checks.note();
  expect(claudeReads).toBe(1);
  expect(codexChecks).toEqual([1]);
});

test('a quit before the launch signs in keeps the checks from ever starting', async () => {
  noteOnlookSession('signed-out');
  const checks = launch();

  checks.stop();
  signIn();
  await checks.note();

  expect(claudeReads).toBe(0);
  expect(codexChecks).toEqual([]);
});

test('a quit part-way through the checks stops the steps it has not reached', async () => {
  signIn();
  const checks = launch();
  const host = registerClaudeHost({
    bin: () => {
      claudeReads += 1;
      checks.stop();
      return undefined;
    },
    browsers: () => [],
  });

  await checks.note();

  expect(claudeReads).toBe(1);
  expect(codexChecks).toEqual([]);
  host.cancel(true);
});

test('a sign-out part-way through the checks stops the steps it has not reached', async () => {
  signIn();
  const checks = launch();
  const host = registerClaudeHost({
    bin: () => {
      claudeReads += 1;
      noteOnlookSession('signed-out');
      return undefined;
    },
    browsers: () => [],
  });

  await checks.note();

  expect(claudeReads).toBe(1);
  expect(codexChecks).toEqual([]);
  host.cancel(true);
});

test('a signed-in launch with no account record yet still starts nothing', async () => {
  noteOnlookSession('signed-in');
  const checks = launch();

  await checks.note();
  expect((await probeAtLaunch()).status).toBe('unknown');
  expect(claudeReads).toBe(0);
});
