import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CodexSetupState } from '@studio/events';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { CodexSetupModel, codexDeviceAuthCommand, type CodexRun } from './model.js';

const savedRoot = process.env['STUDIO_STATE_ROOT'];

beforeEach(() => {
  process.env['STUDIO_STATE_ROOT'] = mkdtempSync(join(tmpdir(), 'codex-model-'));
});

afterEach(() => {
  if (savedRoot === undefined) delete process.env['STUDIO_STATE_ROOT'];
  else process.env['STUDIO_STATE_ROOT'] = savedRoot;
});

function make(): { model: CodexSetupModel; emitted: CodexSetupState[] } {
  const emitted: CodexSetupState[] = [];
  const model = new CodexSetupModel({ emit: (state) => emitted.push(state) });
  return { model, emitted };
}

function started(model: CodexSetupModel, operation: 'check' | 'restore' | 'install', mode: 'silent' | 'explicit'): CodexRun {
  const run = model.start(operation, mode);
  if (run === undefined) throw new Error('expected a run');
  return run;
}

/** A copy that was set up, validated, and then vanished. */
function missingAfterSetup(model: CodexSetupModel): void {
  model.grantConsent();
  const check = started(model, 'check', 'silent');
  model.validated(check, {});
  model.copyMissing();
}

describe('the ChatGPT setup phase', () => {
  it('starts not installed, idle, and consents to nothing', () => {
    const { model, emitted } = make();
    expect(model.phase()).toBe('not-installed');
    expect(model.current()).toEqual({ status: 'idle' });
    expect(model.hasConsent()).toBe(false);
    expect(model.awaitsSetup()).toBe(false);
    expect(emitted).toEqual([]);
  });

  it('names the phase after the operation that owns it', () => {
    for (const [operation, phase] of [['check', 'checking'], ['restore', 'restoring'], ['install', 'installing']] as const) {
      const { model } = make();
      const run = started(model, operation, 'explicit');
      expect(model.phase()).toBe(phase);
      expect(model.isCurrent(run)).toBe(true);
      model.closeRun(run);
      expect(model.phase()).toBe('not-installed');
    }
  });

  it('re-enters not installed when the copy is removed before any setup, and missing-after-setup once there was one', () => {
    const { model } = make();
    const check = started(model, 'check', 'silent');
    model.validated(check, {});
    expect(model.phase()).toBe('ready');
    model.copyMissing();
    expect(model.phase()).toBe('not-installed');

    const { model: consented } = make();
    missingAfterSetup(consented);
    expect(consented.phase()).toBe('missing-after-setup');
    expect(consented.current()).toEqual({ status: 'idle' });
  });

  it('refuses a second operation while one owns the phase', () => {
    const { model } = make();
    const run = started(model, 'restore', 'silent');
    expect(model.start('install', 'explicit')).toBeUndefined();
    model.closeRun(run);
    expect(model.start('install', 'explicit')).toBeDefined();
  });

  it('leaves the phase alone when a copy goes missing during an operation', () => {
    const { model } = make();
    const run = started(model, 'restore', 'silent');
    model.copyMissing();
    expect(model.phase()).toBe('restoring');
    expect(model.isCurrent(run)).toBe(true);
  });

  it('keeps a failure to show when the copy goes missing after it', () => {
    const { model } = make();
    const run = started(model, 'install', 'explicit');
    model.failed(run, { status: 'failed', message: 'offline' });
    model.copyMissing();
    expect(model.phase()).toBe('failed');
    expect(model.current()).toEqual({ status: 'failed', message: 'offline' });
  });
});

describe('what the ChatGPT setup model publishes', () => {
  it('shows an explicit operation moving from checking to downloading to validating', () => {
    const { model, emitted } = make();
    const run = started(model, 'install', 'explicit');
    expect(model.current()).toEqual({ status: 'checking' });
    model.progressed(run, 1, 4);
    expect(model.current()).toEqual({ status: 'downloading', percent: 25 });
    model.downloaded(run, '/cache/codex');
    expect(model.current()).toEqual({ status: 'validating' });
    model.validated(run, { email: 'designer@example.test', plan: 'plus' });
    expect(model.current()).toEqual({ status: 'ready', email: 'designer@example.test', plan: 'plus' });
    expect(emitted.map((state) => state.status)).toEqual(['checking', 'downloading', 'validating', 'ready']);
  });

  it('shows a silent restore downloading, and never its validating step', () => {
    const { model, emitted } = make();
    model.grantConsent();
    const run = started(model, 'restore', 'silent');
    expect(model.current()).toEqual({ status: 'checking' });
    model.progressed(run, 1, 2);
    model.downloaded(run, '/cache/codex');
    expect(model.current()).toEqual({ status: 'downloading', percent: 50 });
    model.validated(run, {});
    expect(emitted.map((state) => state.status)).toEqual(['checking', 'downloading', 'ready']);
  });

  it('keeps the launch check off screen whatever it finds', () => {
    const { model, emitted } = make();
    missingAfterSetup(model);
    const before = emitted.length;
    const run = started(model, 'check', 'silent');
    expect(model.current()).toEqual({ status: 'idle' });
    expect(emitted).toHaveLength(before);
    model.reportedSignedOut(run, 'sign in first');
    expect(model.current()).toEqual({ status: 'signed-out', message: 'sign in first' });
  });

  it('shows a silent operation a tap on Set up adopted', () => {
    const { model } = make();
    const check = started(model, 'check', 'silent');
    model.reveal(check);
    expect(model.current()).toEqual({ status: 'validating' });
    model.closeRun(check);

    model.grantConsent();
    const restore = started(model, 'restore', 'silent');
    model.progressed(restore, 1, 2);
    model.reveal(restore);
    expect(model.current()).toEqual({ status: 'downloading', percent: 50 });
  });

  it('emits once per change and not at all for a repeated percent', () => {
    const { model, emitted } = make();
    const run = started(model, 'install', 'explicit');
    model.progressed(run, 1000, 10_000);
    model.progressed(run, 1001, 10_000);
    model.progressed(run, 1002, 10_000);
    expect(emitted.map((state) => state.status)).toEqual(['checking', 'downloading']);
    model.progressed(run, 2000, 10_000);
    expect(emitted).toHaveLength(3);
  });

  it('reports whole clamped percent, and none at all without a total', () => {
    const { model } = make();
    const run = started(model, 'install', 'explicit');
    model.progressed(run, 1, 3);
    expect(model.current().percent).toBe(33);
    model.progressed(run, 999, 100);
    expect(model.current().percent).toBe(100);
    model.progressed(run, 500);
    expect(model.current().percent).toBeUndefined();
    model.progressed(run, 500, 0);
    expect(model.current().percent).toBeUndefined();
  });

  it('carries the device-auth line into signed-out once the binary is known, never before', () => {
    const { model } = make();
    const first = started(model, 'check', 'explicit');
    model.reportedSignedOut(first, 'nobody home');
    expect(Object.hasOwn(model.current(), 'command')).toBe(false);
    model.binaryFound('/cache/codex-0.147.0/bin/codex');
    const second = started(model, 'check', 'explicit');
    model.reportedSignedOut(second, 'nobody home');
    expect(model.current().command).toBe('/cache/codex-0.147.0/bin/codex login --device-auth');
    const third = started(model, 'check', 'explicit');
    model.validated(third, {});
    expect(Object.hasOwn(model.current(), 'command')).toBe(false);
  });

  it('shows the install failure rather than the sign-in prompt the designer dismissed', () => {
    const { model } = make();
    model.grantConsent();
    const restore = started(model, 'restore', 'silent');
    const login = model.signInStarted();
    expect(login).toBeDefined();
    model.failed(restore, { status: 'failed', message: 'could not download' });
    expect(model.current()).toEqual({ status: 'signing-in' });
    expect(model.signInCancelled(login!)).toBe(true);
    model.signInReleased(login!);
    expect(model.current()).toEqual({ status: 'failed', message: 'could not download' });
  });
});

describe('who owns a ChatGPT setup result', () => {
  it('ignores every result from a run that is no longer current', () => {
    const { model, emitted } = make();
    const stale = started(model, 'install', 'explicit');
    model.closeRun(stale);
    const current = started(model, 'install', 'explicit');
    const before = emitted.length;
    model.progressed(stale, 1, 2);
    model.downloaded(stale, '/cache/stale');
    expect(model.validated(stale, { email: 'stale@example.test' })).toBe(false);
    model.reportedSignedOut(stale, 'stale');
    model.failed(stale, { status: 'broken', message: 'stale' });
    expect(emitted).toHaveLength(before);
    expect(model.isCurrent(current)).toBe(true);
    expect(model.phase()).toBe('installing');
  });

  it('ignores a download callback that arrives once the operation is validating', () => {
    const { model, emitted } = make();
    const run = started(model, 'install', 'explicit');
    model.progressed(run, 1, 2);
    model.downloaded(run, '/cache/codex');
    const before = emitted.length;
    const validating = model.current();
    model.progressed(run, 2, 2);
    expect(model.current()).toStrictEqual(validating);
    expect(emitted).toHaveLength(before);
  });

  it('adopts a silent operation once, and never a stale or absent one', () => {
    const { model, emitted } = make();
    const stale = started(model, 'check', 'silent');
    model.closeRun(stale);
    const before = emitted.length;
    model.reveal(stale);
    expect(emitted).toHaveLength(before);
    const current = started(model, 'check', 'silent');
    model.reveal(current);
    expect(model.current()).toEqual({ status: 'validating' });
    const after = emitted.length;
    model.reveal(current);
    expect(emitted).toHaveLength(after);
  });

  it('settles a cancelled operation back to the phase it interrupted', () => {
    const { model } = make();
    missingAfterSetup(model);
    const restore = started(model, 'restore', 'silent');
    model.progressed(restore, 1, 2);
    model.cancelRun(restore);
    expect(model.phase()).toBe('missing-after-setup');
    expect(model.awaitsSetup()).toBe(false);
    expect(model.current()).toEqual({ status: 'idle' });
    expect(model.validated(restore, {})).toBe(false);
    expect(model.phase()).toBe('missing-after-setup');
  });

  it('accepts a tap on Set up inside the window a cancelled operation is still unwinding', () => {
    const { model } = make();
    missingAfterSetup(model);
    const restore = started(model, 'restore', 'silent');
    model.cancelRun(restore);
    const install = started(model, 'install', 'explicit');
    expect(model.phase()).toBe('installing');
    model.validated(install, {});
    expect(model.phase()).toBe('ready');
    model.closeRun(restore);
    expect(model.phase()).toBe('ready');
  });

  it('marks ready only for a validation that answered, not for an operation that simply ended', () => {
    const { model } = make();
    const ended = started(model, 'check', 'silent');
    model.closeRun(ended);
    expect(model.phase()).toBe('not-installed');

    const signedOut = started(model, 'check', 'silent');
    model.reportedSignedOut(signedOut, 'sign in first');
    expect(model.phase()).toBe('installed');
    expect(model.isReady()).toBe(false);
    expect(model.current()).toEqual({ status: 'signed-out', message: 'sign in first' });
  });

  it('holds a verdict back while a login owns the surface, and shows it once the login goes', () => {
    const { model } = make();
    const run = started(model, 'check', 'silent');
    const login = model.signInStarted();
    expect(login).toBeDefined();
    expect(model.publishes(run)).toBe(false);
    expect(model.validated(run, { email: 'old@example.test' })).toBe(false);
    model.closeRun(run);
    model.signInFailed(login!, 'sign-in did not complete');
    model.signInReleased(login!);
    expect(model.phase()).toBe('not-installed');
    expect(model.current()).toEqual({ status: 'signed-out', message: 'sign-in did not complete' });
  });

  it('lets a login validate on its own run and refuses a dismissal once it does', () => {
    const { model } = make();
    const login = model.signInStarted();
    expect(login).toBeDefined();
    expect(model.signInStarted()).toBeUndefined();
    model.signInOpened(login!, 'https://example.test/auth');
    expect(model.current()).toEqual({ status: 'signing-in', authUrl: 'https://example.test/auth' });
    const run = model.signInValidating(login!);
    expect(run).toBeDefined();
    expect(model.current()).toEqual({ status: 'validating' });
    expect(model.signInCancelled(login!)).toBe(false);
    model.validated(run!, { email: 'designer@example.test' });
    model.signInEnded(login!);
    model.signInReleased(login!);
    expect(model.current()).toEqual({ status: 'ready', email: 'designer@example.test' });
  });

  it('refuses login transitions out of order and after the login was released', () => {
    const { model, emitted } = make();
    const login = model.signInStarted();
    expect(login).toBeDefined();
    expect(model.signInValidating(login!)).toBeUndefined();
    model.signInOpened(login!, 'https://example.test/auth');
    model.signInOpened(login!, 'https://example.test/second');
    expect(model.current().authUrl).toBe('https://example.test/auth');
    model.signInReleased(login!);
    const after = emitted.length;
    model.signInOpened(login!, 'https://example.test/third');
    model.signInFailed(login!, 'late');
    model.signInCancelled(login!);
    expect(model.signInValidating(login!)).toBeUndefined();
    expect(emitted).toHaveLength(after);
  });
});

describe('what a failed ChatGPT setup leaves behind', () => {
  it('waits for Set up after a failed restore or install, and revalidates after a failed check', () => {
    for (const operation of ['restore', 'install'] as const) {
      const { model } = make();
      const run = started(model, operation, 'explicit');
      model.failed(run, { status: 'failed', message: 'offline' });
      expect(model.awaitsSetup()).toBe(true);
    }
    const { model } = make();
    const check = started(model, 'check', 'silent');
    model.failed(check, { status: 'failed', message: 'could not connect' });
    expect(model.awaitsSetup()).toBe(false);
    expect(model.current()).toEqual({ status: 'failed', message: 'could not connect' });
  });

  it('asks the next download to replace the copy only for a failure a replacement fixes', () => {
    for (const status of ['broken', 'outdated'] as const) {
      const { model } = make();
      const run = started(model, 'check', 'silent');
      model.failed(run, { status, message: 'needs replacement' });
      expect(started(model, 'install', 'explicit').force).toBe(true);
    }
    const { model } = make();
    const run = started(model, 'check', 'silent');
    model.failed(run, { status: 'failed', message: 'could not connect' });
    expect(started(model, 'install', 'explicit').force).toBe(false);
  });

  it('holds replacement intent through a sign-in whose own check fails', () => {
    const { model } = make();
    const broken = started(model, 'check', 'silent');
    model.failed(broken, { status: 'broken', message: 'needs replacement' });
    const login = model.signInStarted();
    expect(login).toBeDefined();
    model.signInOpened(login!, 'https://example.test/auth');
    const run = model.signInValidating(login!);
    expect(run).toBeDefined();
    expect(run!.force).toBe(false);
    model.failed(run!, { status: 'failed', message: 'could not connect' });
    model.signInReleased(login!);
    expect(started(model, 'install', 'explicit').force).toBe(true);
  });

  it('holds replacement intent until a download settles it', () => {
    const { model } = make();
    const broken = started(model, 'check', 'silent');
    model.failed(broken, { status: 'broken', message: 'needs replacement' });
    const first = started(model, 'install', 'explicit');
    expect(first.force).toBe(true);
    model.failed(first, { status: 'failed', message: 'offline' });
    const second = started(model, 'install', 'explicit');
    expect(second.force).toBe(true);
    model.downloaded(second, '/cache/codex');
    model.validated(second, {});
    const third = started(model, 'install', 'explicit');
    expect(third.force).toBe(false);
  });
});

describe('ChatGPT setup consent', () => {
  it('holds a grant this launch even when the state root refuses the write', () => {
    mkdirSync(join(process.env['STUDIO_STATE_ROOT']!, 'codex-setup-consent.json'));
    const { model } = make();
    expect(model.hasConsent()).toBe(false);
    model.grantConsent();
    expect(model.hasConsent()).toBe(true);
  });

  it('reads a grant a previous launch saved', () => {
    const { model } = make();
    model.grantConsent();
    const { model: next } = make();
    expect(next.hasConsent()).toBe(true);
  });

  it('grants consent on its own once a download arrived', () => {
    const { model } = make();
    const run = started(model, 'install', 'explicit');
    expect(model.hasConsent()).toBe(false);
    model.downloaded(run, '/cache/codex');
    expect(model.hasConsent()).toBe(true);
  });
});

describe('codexDeviceAuthCommand', () => {
  it('quotes a path only when the shell would split it', () => {
    expect(codexDeviceAuthCommand('/a/codex')).toBe('/a/codex login --device-auth');
    expect(codexDeviceAuthCommand('/Users/o b/codex')).toBe("'/Users/o b/codex' login --device-auth");
    expect(codexDeviceAuthCommand("/it's/codex")).toBe("'/it'\\''s/codex' login --device-auth");
  });
});
