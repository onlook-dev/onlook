import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ipcMain } from 'electron';
import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { IPC_INVOKE, type AgentConnection, type ClaudeSetupState } from '@studio/events';

// A build that signs people in: a source build has no sign-in to be outside of.
mock.module('@onlook/cloud-provider', () => ({ identity: { enabled: () => true } }));

const { noteOnlookSession } = await import('../cloud/access.js');
const { completeOnboarding, resetOnboardingCache } = await import('../onboarding/state.js');
const { resetIdentityCache, writeIdentity } = await import('../identity/store.js');
const { resetSettingsCache } = await import('../settings/state.js');
const { cancelClaudeLoginForQuit, registerClaudeHost } = await import('../claude/index.js');
const { setViewSource } = await import('../window/host.js');
const { disposeAgentHost, registerAgentHost } = await import('./index.js');

const invokes = new Map<string, Parameters<typeof ipcMain.handle>[1]>();
const registrations = spyOn(ipcMain, 'handle').mockImplementation((channel, listener) => {
  invokes.set(channel, listener);
});
const tab = Object.assign(new EventEmitter(), { id: 71, mainFrame: {}, isDestroyed: () => false, send: () => undefined }) as unknown as Electron.WebContents;
const event = { sender: tab, senderFrame: tab.mainFrame } as Electron.IpcMainInvokeEvent;

const keys = ['HOME', 'STUDIO_STATE_ROOT', 'STUDIO_FIRST_RUN', 'STUDIO_ONBOARDING', 'STUDIO_HARNESS', 'STUDIO_AGENT_PROBE', 'CLAUDE_CONFIG_DIR'] as const;
const saved = new Map<string, string | undefined>();
let home: string;
let claudeReads: number;

/** What the renderer asks for at launch, through the channels main registers. */
const probeAtLaunch = (): Promise<AgentConnection> =>
  invokes.get(IPC_INVOKE.agentProbe)!(event, {}) as Promise<AgentConnection>;
const claudeStatusAtLaunch = (): Promise<ClaudeSetupState> =>
  invokes.get(IPC_INVOKE.claudeStatus)!(event, {}) as Promise<ClaudeSetupState>;

function launch(): void {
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
  registerAgentHost({ isDev: false });
}

beforeEach(() => {
  for (const key of keys) saved.set(key, process.env[key]);
  const root = mkdtempSync(join(tmpdir(), 'studio-signed-out-startup-'));
  home = join(root, 'home');
  mkdirSync(home);
  process.env['HOME'] = home;
  process.env['STUDIO_STATE_ROOT'] = join(root, 'onlook');
  // A verdict without a child: a probe that runs at all is then the only thing that can answer `ok`.
  process.env['STUDIO_AGENT_PROBE'] = 'ok';
  for (const key of ['STUDIO_FIRST_RUN', 'STUDIO_ONBOARDING', 'STUDIO_HARNESS', 'CLAUDE_CONFIG_DIR']) delete process.env[key];
  claudeReads = 0;
  invokes.clear();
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

test('an onboarded install launching signed out starts no agent for its passive reads or its quit', async () => {
  noteOnlookSession('signed-out');
  launch();

  expect((await claudeStatusAtLaunch()).status).toBe('idle');
  expect((await probeAtLaunch()).status).toBe('unknown');
  expect((await probeAtLaunch()).status).toBe('unknown');

  await disposeAgentHost();
  expect(claudeReads).toBe(0);
  expect(readdirSync(home)).toEqual([]);
});

test('signing in lets the same passive read reach the connection check', async () => {
  noteOnlookSession('signed-in');
  writeIdentity({ email: 'someone@example.test', source: 'provider', subject: 'account-1' });
  launch();

  expect((await probeAtLaunch()).status).toBe('ok');
  expect(claudeReads).toBe(0);
});

test('a signed-in launch with no account record yet still starts nothing', async () => {
  noteOnlookSession('signed-in');
  launch();

  expect((await probeAtLaunch()).status).toBe('unknown');
  expect(claudeReads).toBe(0);
});
