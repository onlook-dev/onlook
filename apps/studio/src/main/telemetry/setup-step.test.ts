import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { ClaudeHost } from '../claude/index.js';
import { prepareCodexForSession, registerCodexHost } from '../codex/index.js';
import { writeCodexSetupConsent } from '../codex/consent.js';
import { CODEX_VERSION } from '../codex/paths.js';
import type { AcquireResult } from '../codex/acquire.js';
import { settle } from '@studio/fixtures';
import { ClaudeBrowserPreparationError } from '../claude/browsers.js';
import type { ClaudeLoginHandle } from '../claude/login.js';
import { resetIdentityCache } from '../identity/store.js';
import { capture, initTelemetry, peekQueueForTesting, resetTelemetryForTesting, setAppForTesting } from './index.js';
import { checkSetupAbandoned, recordAgentSetupStep, resetSetupTelemetryForTesting } from './setup-step.js';
import { EventEmitter } from 'node:events';
import type { AppUpdater } from 'electron-updater';
import { createUpdateSession } from '../updater/session.js';
import { UpdateMachine } from '../updater/machine.js';

const ENV_KEYS = [
  'STUDIO_STATE_ROOT',
  'STUDIO_POSTHOG_KEY',
  'STUDIO_POSTHOG_HOST',
  'STUDIO_TELEMETRY',
  'MAIN_VITE_POSTHOG_KEY',
  'AGENT_HEADLESS',
  'STUDIO_TELEMETRY_HEADLESS',
] as const;
let previousEnv: Array<string | undefined>;
let root: string;
const realFetch = globalThis.fetch;

it('Windows-style update checks report started, available, and up-to-date outcomes', async () => {
  let available = true;
  const updater = Object.assign(new EventEmitter(), { checkForUpdates: async () => ({ isUpdateAvailable: available, updateInfo: { version: '2.0.1' } }), downloadUpdate: async () => [], quitAndInstall: () => {} });
  const machine = new UpdateMachine({ emit: () => {}, waitForNativeStage: false });
  const session = createUpdateSession(updater as unknown as AppUpdater, machine);
  try {
    await session.check(true);
    available = false;
    await session.check();
    const events = peekQueueForTesting().filter(({ event }) => event === 'update_check_started' || event === 'update_check_completed');
    expect(events.map(({ event, properties }) => [event, properties['requested'], properties['outcome']])).toEqual([
      ['update_check_started', true, undefined], ['update_check_completed', true, 'available'],
      ['update_check_started', false, undefined], ['update_check_completed', false, 'up_to_date'],
    ]);
  } finally { session.dispose(); }
});

it('update checks keep diagnostics while an explicit retry recovers a refused release', async () => {
  let downloads = 0;
  const updater = Object.assign(new EventEmitter(), {
    checkForUpdates: async () => {
      updater.emit('checking-for-update');
      updater.emit('update-available', { version: '2.0.1' });
      return { isUpdateAvailable: true, updateInfo: { version: '2.0.1' } };
    },
    downloadUpdate: async () => {
      downloads += 1;
      updater.emit('update-downloaded', { version: '2.0.1' });
      return [];
    },
    quitAndInstall: () => {},
  });
  const machine = new UpdateMachine({ emit: () => {}, waitForNativeStage: false });
  const session = createUpdateSession(updater as unknown as AppUpdater, machine, undefined, undefined, undefined, { refusedVersion: '2.0.1' });
  try {
    await session.check();
    expect(downloads).toBe(0);
    expect(machine.current()).toMatchObject({ status: 'error', message: 'UPDATE_AUTHORIZATION_DENIED' });
    await session.check(true);
    expect(downloads).toBe(1);
    expect(machine.current().status).toBe('downloaded');
    const events = peekQueueForTesting().filter(({ event }) => event === 'update_check_started' || event === 'update_check_completed');
    expect(events.map(({ event, properties }) => [event, properties['requested'], properties['outcome']])).toEqual([
      ['update_check_started', false, undefined], ['update_check_completed', false, 'available'],
      ['update_check_started', true, undefined], ['update_check_completed', true, 'available'],
    ]);
  } finally { session.dispose(); }
});

it('setup fallback and its dead end keep the same scrubbed cause for the correct harness', () => {
  recordAgentSetupStep('claude', 'fallback', { outcome: 'failed', failure: { error: 'spawn EACCES C:\\private\\agent.exe', exitCode: 5 } });
  recordAgentSetupStep('codex', 'fallback', { outcome: 'timeout' });
  capture('dead_end_shown', { state: 'setup_failed', error_class: 'unknown', harness: 'claude' });
  const events = peekQueueForTesting();
  const deadEnd = events.find(({ event }) => event === 'dead_end_shown');
  expect(deadEnd?.properties).toMatchObject({ harness: 'claude', error_class: 'spawn_eacces', exit_code: 5, failure_cause: 'spawn_eacces' });
  expect(events.every(({ properties }) => !('stderr_class' in properties))).toBe(true);
  expect(JSON.stringify(events)).not.toContain('private');
  recordAgentSetupStep('claude', 'sign_in_started');
  capture('dead_end_shown', { state: 'setup_failed', error_class: 'unknown', harness: 'claude' });
  expect(peekQueueForTesting().at(-1)?.properties['error_class']).toBe('unknown');
});

beforeEach(() => {
  previousEnv = ENV_KEYS.map((key) => process.env[key]);
  for (const key of ENV_KEYS) delete process.env[key];
  process.env['STUDIO_POSTHOG_KEY'] = 'phc_test';
  globalThis.fetch = (() => Promise.resolve(new Response('{"status":1}'))) as unknown as typeof fetch;
  resetTelemetryForTesting();
  resetSetupTelemetryForTesting();
  resetIdentityCache();
  root = mkdtempSync(join(tmpdir(), 'studio-browser-telemetry-'));
  process.env['STUDIO_STATE_ROOT'] = root;
  setAppForTesting({ getPath: () => root, getVersion: () => '0.0.0-test', getLocale: () => 'en-US', isPackaged: false });
  initTelemetry();
});

afterEach(() => {
  resetTelemetryForTesting();
  resetSetupTelemetryForTesting();
  resetIdentityCache();
  setAppForTesting(undefined);
  globalThis.fetch = realFetch;
  for (const [index, key] of ENV_KEYS.entries()) {
    const value = previousEnv[index];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe('Claude browser choice telemetry', () => {
  it.each(['download', 'validation', 'validation-rejection'] as const)('retains and reports %s restore failure underneath an active login without replacing its UI', async (stage) => {
    const originalCache = process.env['STUDIO_CODEX_CACHE_ROOT'];
    process.env['STUDIO_CODEX_CACHE_ROOT'] = join(root, 'empty-codex-cache');
    const acquired = Promise.withResolvers<AcquireResult>();
    const validating = Promise.withResolvers<void>();
    const validation = Promise.withResolvers<void>();
    const opened = Promise.withResolvers<void>();
    const completed = Promise.withResolvers<{ success: boolean }>();
    let attempts = 0;
    try {
      writeCodexSetupConsent();
      const host = registerCodexHost({
        acquire: async () => { attempts += 1; return acquired.promise; },
        validate: async () => {
          validating.resolve();
          await validation.promise;
          if (stage === 'validation-rejection') throw new Error('synthetic fetch failed');
          return { outcome: 'failed', failure: 'connection', message: 'synthetic fetch failed' };
        },
        startLogin: async () => ({ authUrl: 'https://example.test/auth', loginId: 'fixture', completed: completed.promise, cancel: async () => { completed.resolve({ success: false }); } }),
        openExternal: async () => { opened.resolve(); },
      });
      const restoring = host.preCheck();
      if (stage !== 'download') {
        acquired.resolve({ outcome: 'ok', root: join(root, 'restored-codex'), bin: join(root, 'restored-codex', 'codex'), downloaded: true });
        await validating.promise;
      }
      host.signIn();
      if (stage === 'download') acquired.resolve({ outcome: 'failed', failure: 'download', message: 'synthetic download failure' });
      else validation.resolve();
      await restoring;
      await opened.promise;
      expect(host.current().status).toBe('signing-in');
      await host.cancelSignIn();
      await settle();
      await host.preCheck();
      expect(host.current().status).toBe('failed');
      expect(attempts).toBe(1);
      const failures = peekQueueForTesting().filter(({ event, properties }) => event === 'agent_setup_step' && properties['step'] === 'fallback' && properties['error_class'] === 'network');
      expect(failures).toHaveLength(1);
    } finally {
      if (originalCache === undefined) delete process.env['STUDIO_CODEX_CACHE_ROOT'];
      else process.env['STUDIO_CODEX_CACHE_ROOT'] = originalCache;
    }
  });

  it('reports silent Codex restoration failures with scalar diagnostics and no raw error', async () => {
    const originalCache = process.env['STUDIO_CODEX_CACHE_ROOT'];
    process.env['STUDIO_CODEX_CACHE_ROOT'] = join(root, 'empty-codex-cache');
    try {
      writeCodexSetupConsent();
      const host = registerCodexHost({ acquire: async () => ({ outcome: 'failed', failure: 'download', message: '/synthetic/private/location ECONNRESET' }) });
      await host.preCheck();
      expect(host.current().status).toBe('failed');
      const failures = peekQueueForTesting().filter(({ event, properties }) => event === 'agent_setup_step' && properties['step'] === 'fallback');
      expect(failures).toHaveLength(1);
      expect(failures[0]?.properties).toMatchObject({ provider: 'codex', outcome: 'failed', error_class: 'network', setup_operation: 'restore' });
      expect(JSON.stringify(failures)).not.toContain('/synthetic/private/location');
      expect(Object.values(failures[0]!.properties).every((value) => value === null || ['string', 'number', 'boolean'].includes(typeof value))).toBe(true);
    } finally {
      if (originalCache === undefined) delete process.env['STUDIO_CODEX_CACHE_ROOT'];
      else process.env['STUDIO_CODEX_CACHE_ROOT'] = originalCache;
    }
  });

  it('counts a silent Codex restoration nobody asked for, without claiming a completed setup', async () => {
    const originalCache = process.env['STUDIO_CODEX_CACHE_ROOT'];
    const cacheRoot = join(root, 'restoring-codex-cache');
    process.env['STUDIO_CODEX_CACHE_ROOT'] = cacheRoot;
    try {
      writeCodexSetupConsent();
      const restored = join(cacheRoot, `codex-${CODEX_VERSION}`);
      const host = registerCodexHost({
        acquire: async () => {
          mkdirSync(restored, { recursive: true });
          for (const name of ['codex', 'codex-code-mode-host']) {
            writeFileSync(join(restored, name), '#!/bin/sh\nexit 0\n');
            chmodSync(join(restored, name), 0o755);
          }
          return { outcome: 'ok', root: restored, bin: join(restored, 'codex'), downloaded: true };
        },
        validate: async () => ({ outcome: 'ok', message: 'signed in' }),
      });
      await host.preCheck();
      expect(host.current().status).toBe('ready');
      const steps = peekQueueForTesting().filter(({ event }) => event === 'agent_setup_step');
      expect(steps.map(({ properties }) => [properties['step'], properties['setup_operation']])).toEqual([['restored', 'restore']]);
      expect(peekQueueForTesting().some(({ event }) => event === 'agent_setup_completed')).toBe(false);
    } finally {
      if (originalCache === undefined) delete process.env['STUDIO_CODEX_CACHE_ROOT'];
      else process.env['STUDIO_CODEX_CACHE_ROOT'] = originalCache;
    }
  });

  it('reports a restore the designer adopted mid-download as the connected restore it is', async () => {
    const originalCache = process.env['STUDIO_CODEX_CACHE_ROOT'];
    const cacheRoot = join(root, 'adopted-codex-cache');
    process.env['STUDIO_CODEX_CACHE_ROOT'] = cacheRoot;
    const release = Promise.withResolvers<void>();
    try {
      writeCodexSetupConsent();
      const restored = join(cacheRoot, `codex-${CODEX_VERSION}`);
      const host = registerCodexHost({
        acquire: async (options) => {
          options.onProgress?.({ receivedBytes: 1, totalBytes: 2 });
          await release.promise;
          mkdirSync(restored, { recursive: true });
          for (const name of ['codex', 'codex-code-mode-host']) {
            writeFileSync(join(restored, name), '#!/bin/sh\nexit 0\n');
            chmodSync(join(restored, name), 0o755);
          }
          return { outcome: 'ok', root: restored, bin: join(restored, 'codex'), downloaded: true };
        },
        validate: async () => ({ outcome: 'ok', message: 'signed in' }),
      });
      const restoring = host.preCheck();
      expect(host.current().status).toBe('downloading');
      expect(host.install()).toEqual({ accepted: true });
      release.resolve();
      await restoring;
      expect(host.current().status).toBe('ready');
      const steps = peekQueueForTesting().filter(({ event }) => event === 'agent_setup_step');
      expect(steps.map(({ properties }) => [properties['step'], properties['setup_operation']])).toEqual([['connected', 'restore']]);
    } finally {
      if (originalCache === undefined) delete process.env['STUDIO_CODEX_CACHE_ROOT'];
      else process.env['STUDIO_CODEX_CACHE_ROOT'] = originalCache;
    }
  });

  it('keeps a download the designer left running out of the abandoned column', async () => {
    const originalCache = process.env['STUDIO_CODEX_CACHE_ROOT'];
    const cacheRoot = join(root, 'left-running-codex-cache');
    process.env['STUDIO_CODEX_CACHE_ROOT'] = cacheRoot;
    const release = Promise.withResolvers<void>();
    try {
      const installed = join(cacheRoot, `codex-${CODEX_VERSION}`);
      const host = registerCodexHost({
        acquire: async () => {
          await release.promise;
          mkdirSync(installed, { recursive: true });
          for (const name of ['codex', 'codex-code-mode-host']) {
            writeFileSync(join(installed, name), '#!/bin/sh\nexit 0\n');
            chmodSync(join(installed, name), 0o755);
          }
          return { outcome: 'ok', root: installed, bin: join(installed, 'codex'), downloaded: true };
        },
        validate: async () => ({ outcome: 'ok', message: 'signed in' }),
      });
      host.install();
      const installing = host.preCheck();
      await host.cancelSignIn();
      release.resolve();
      await installing;
      expect(host.current().status).toBe('ready');
      const steps = peekQueueForTesting().filter(({ event }) => event === 'agent_setup_step' || event === 'agent_setup_abandoned');
      expect(steps.map(({ event, properties }) => [event, properties['step'], properties['setup_operation']])).toEqual([
        ['agent_setup_step', 'install_started', undefined],
        ['agent_setup_step', 'connected', 'install'],
      ]);
    } finally {
      if (originalCache === undefined) delete process.env['STUDIO_CODEX_CACHE_ROOT'];
      else process.env['STUDIO_CODEX_CACHE_ROOT'] = originalCache;
    }
  });

  it('reports the setup the designer adopted while the launch check was still running', async () => {
    const originalCache = process.env['STUDIO_CODEX_CACHE_ROOT'];
    const cacheRoot = join(root, 'adopted-check-codex-cache');
    const present = join(cacheRoot, `codex-${CODEX_VERSION}`);
    process.env['STUDIO_CODEX_CACHE_ROOT'] = cacheRoot;
    mkdirSync(present, { recursive: true });
    for (const name of ['codex', 'codex-code-mode-host']) {
      writeFileSync(join(present, name), '#!/bin/sh\nexit 0\n');
      chmodSync(join(present, name), 0o755);
    }
    const validating = Promise.withResolvers<void>();
    const validation = Promise.withResolvers<void>();
    try {
      const host = registerCodexHost({
        validate: async () => {
          validating.resolve();
          await validation.promise;
          return { outcome: 'ok', message: 'signed in' };
        },
      });
      const checking = host.preCheck();
      await validating.promise;
      expect(host.install()).toEqual({ accepted: true });
      validation.resolve();
      await checking;
      const steps = peekQueueForTesting().filter(({ event }) => event === 'agent_setup_step');
      expect(steps.map(({ properties }) => [properties['step'], properties['setup_operation']])).toEqual([['connected', 'check']]);
    } finally {
      if (originalCache === undefined) delete process.env['STUDIO_CODEX_CACHE_ROOT'];
      else process.env['STUDIO_CODEX_CACHE_ROOT'] = originalCache;
    }
  });

  it('leaves an open setup attempt its own last step when a background restore lands under it', () => {
    recordAgentSetupStep('codex', 'install_started', { entryPoint: 'settings' });
    recordAgentSetupStep('codex', 'restored', { operation: 'restore' });
    checkSetupAbandoned('codex');
    const abandoned = peekQueueForTesting().filter(({ event }) => event === 'agent_setup_abandoned');
    expect(abandoned).toHaveLength(1);
    expect(abandoned[0]?.properties).toMatchObject({ provider: 'codex', last_step: 'install_started' });
  });

  it('reports the launch check that failed on a runtime the session still starts on', async () => {
    const originalCache = process.env['STUDIO_CODEX_CACHE_ROOT'];
    const cacheRoot = join(root, 'present-codex-cache');
    const present = join(cacheRoot, `codex-${CODEX_VERSION}`);
    process.env['STUDIO_CODEX_CACHE_ROOT'] = cacheRoot;
    mkdirSync(present, { recursive: true });
    for (const name of ['codex', 'codex-code-mode-host']) {
      writeFileSync(join(present, name), '#!/bin/sh\nexit 0\n');
      chmodSync(join(present, name), 0o755);
    }
    try {
      const host = registerCodexHost({ validate: async () => ({ outcome: 'failed', failure: 'timeout', message: 'synthetic detail' }) });
      expect(await prepareCodexForSession()).toBeUndefined();
      expect(host.current().status).toBe('failed');
      const failures = peekQueueForTesting().filter(({ event, properties }) => event === 'agent_setup_step' && properties['step'] === 'fallback');
      expect(failures).toHaveLength(1);
      expect(failures[0]?.properties).toMatchObject({ provider: 'codex', outcome: 'failed', setup_operation: 'check' });
      expect(JSON.stringify(failures)).not.toContain('synthetic detail');
    } finally {
      if (originalCache === undefined) delete process.env['STUDIO_CODEX_CACHE_ROOT'];
      else process.env['STUDIO_CODEX_CACHE_ROOT'] = originalCache;
    }
  });

  it('keeps browser choice alongside attempt tracking without leaking it into a skipped attempt', () => {
    recordAgentSetupStep('claude', 'opened', { entryPoint: 'editor' });
    recordAgentSetupStep('claude', 'sign_in_started', { browserChoice: 'other' });
    checkSetupAbandoned('claude');
    recordAgentSetupStep('claude', 'opened', { entryPoint: 'onboarding' });
    recordAgentSetupStep('claude', 'skipped', { reason: 'provider_detected' });
    checkSetupAbandoned('claude');
    const events = peekQueueForTesting();
    const signIn = events.find(({ event, properties }) => event === 'agent_setup_step' && properties['step'] === 'sign_in_started');
    expect(signIn?.properties).toMatchObject({ browser_choice: 'other', entry_point: 'editor' });
    const abandoned = events.filter(({ event }) => event === 'agent_setup_abandoned');
    expect(abandoned).toHaveLength(1);
    expect(abandoned[0]!.properties).toMatchObject({ provider: 'claude', last_step: 'sign_in_started', entry_point: 'editor' });
    expect(abandoned[0]!.properties).not.toHaveProperty('browser_choice');
    const skipped = events.find(({ event, properties }) => event === 'agent_setup_step' && properties['step'] === 'skipped');
    expect(skipped?.properties).toMatchObject({ reason: 'provider_detected', entry_point: 'onboarding' });
    expect(skipped?.properties).not.toHaveProperty('browser_choice');
  });

  it('records failed sign-in telemetry while a removed selected browser leaves the host retryable', async () => {
    const host = new ClaudeHost({
      browsers: () => [{ id: 'fixture-removed', name: 'Fixture Browser', isDefault: false }],
      bin: () => '/fixture/claude',
      env: async () => ({}),
      emit: () => undefined,
      runStatus: async () => ({ ok: false, out: '', err: '', timedOut: false, missing: false, exitCode: 1 }),
      browserLogin: async () => { throw new ClaudeBrowserPreparationError(); },
    });
    await host.detect({ fresh: true });
    expect(host.signIn({ browserId: 'fixture-removed', entryPoint: 'editor' })).toEqual({ accepted: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(host.current()).toMatchObject({ status: 'signed-out', detail: 'exited' });
    const fallback = peekQueueForTesting().find(({ event, properties }) => event === 'agent_setup_step' && properties['step'] === 'fallback');
    expect(fallback?.properties).toMatchObject({ provider: 'claude', outcome: 'failed', entry_point: 'editor' });
    const completed = peekQueueForTesting().find(({ event }) => event === 'agent_setup_completed');
    expect(completed).toBeUndefined();
  });

  it('records only default or other for accepted sign-in choices and nothing for malicious IDs', async () => {
    const browsers = [
      { id: 'fixture-default-id', name: 'Private Default Browser', isDefault: true },
      { id: 'fixture-other-id', name: 'Private Other Browser', isDefault: false },
    ];
    const handle: ClaudeLoginHandle = {
      authUrl: '',
      completed: Promise.resolve('cancelled'),
      exitCode: () => null,
      loginFailed: () => false,
      submitCode: () => false,
      cancel: () => undefined,
      onRejected: () => undefined,
      openPage: async () => undefined,
    };
    for (const browserId of [undefined, browsers[0]!.id, browsers[1]!.id, '/private/injected.app']) {
      const host = new ClaudeHost({
        browsers: () => browsers,
        bin: () => '/fixture/claude',
        env: async () => ({}),
        emit: () => undefined,
        runStatus: async () => ({ ok: false, out: '', err: '', timedOut: false, missing: false, exitCode: 1 }),
        startLogin: async () => handle,
        browserLogin: async () => handle,
      });
      await host.detect({ fresh: true });
      expect(host.signIn({ browserId, entryPoint: 'settings' }).accepted).toBe(browserId !== '/private/injected.app');
      await Promise.resolve();
      await Promise.resolve();
    }
    const choices = peekQueueForTesting()
      .filter(({ event, properties }) => event === 'agent_setup_step' && properties['step'] === 'sign_in_started')
      .map(({ properties }) => properties['browser_choice']);
    expect(choices).toEqual(['default', 'default', 'other']);
    const serialized = JSON.stringify(peekQueueForTesting());
    for (const browser of browsers) {
      expect(serialized).not.toContain(browser.id);
      expect(serialized).not.toContain(browser.name);
    }
    expect(serialized).not.toContain('/private/injected.app');
  });

  it('does not carry browser choices into subsequent steps or completion events', () => {
    recordAgentSetupStep('claude', 'sign_in_started', { entryPoint: 'editor', browserChoice: 'other' });
    recordAgentSetupStep('claude', 'page_reopened');
    recordAgentSetupStep('claude', 'connected');
    const events = peekQueueForTesting().filter(({ event }) => event === 'agent_setup_step' || event === 'agent_setup_completed');
    expect(events[0]!.properties['browser_choice']).toBe('other');
    expect(events.slice(1).every(({ properties }) => !('browser_choice' in properties))).toBe(true);
  });
});
