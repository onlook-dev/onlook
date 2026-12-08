import { describe, expect, it } from 'bun:test';
import { createWebClaimHandler, type WebClaimDeps } from './index.js';

type Scheduled = { delay: number; fn: () => void; cancelled: boolean };

function makeDeps(overrides?: Partial<WebClaimDeps>) {
  let time = 0;
  const scheduled: Scheduled[] = [];
  const sessionListeners = new Set<() => void>();
  let signedIn = false;
  let accountReady = false;
  let claimResult: boolean | Error = true;
  const claimCalls: string[] = [];

  const deps: WebClaimDeps = {
    async claim(value) {
      claimCalls.push(value);
      if (claimResult instanceof Error) throw claimResult;
      return claimResult;
    },
    isSignedIn: () => signedIn,
    isAccountReady: () => accountReady,
    onSessionChanged(listener) {
      sessionListeners.add(listener);
      return () => sessionListeners.delete(listener);
    },
    now: () => time,
    schedule(delayMs, fn) {
      const entry: Scheduled = { delay: delayMs, fn, cancelled: false };
      scheduled.push(entry);
      return { cancel: () => { entry.cancelled = true; } };
    },
    ...overrides,
  };

  return {
    deps,
    get time() { return time; },
    set time(t: number) { time = t; },
    get signedIn() { return signedIn; },
    set signedIn(v: boolean) { signedIn = v; },
    get accountReady() { return accountReady; },
    set accountReady(v: boolean) { accountReady = v; },
    get claimResult() { return claimResult; },
    set claimResult(v: boolean | Error) { claimResult = v; },
    claimCalls,
    scheduled,
    sessionListeners,
    fireSessionChange() {
      for (const listener of sessionListeners) listener();
    },
    async runScheduled() {
      const pending = scheduled.filter((s) => !s.cancelled);
      scheduled.length = 0;
      for (const entry of pending) {
        time += entry.delay;
        entry.fn();
      }
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

const FIXTURE = 'a'.repeat(64);

function cloudError(code: string): Error {
  const error = new Error('cloud error');
  (error as unknown as { data: { code: string } }).data = { code };
  return error;
}

describe('createWebClaimHandler', () => {
  it('calls the cloud claim when signed in and the account is ready', async () => {
    const ctx = makeDeps();
    ctx.signedIn = true;
    ctx.accountReady = true;
    const handler = createWebClaimHandler(ctx.deps);
    handler.receive(FIXTURE);
    await Promise.resolve();
    await Promise.resolve();
    expect(ctx.claimCalls).toEqual([FIXTURE]);
    expect(handler._phase()).toBe('done');
  });

  it('waits for sign-in before calling the cloud claim', async () => {
    const ctx = makeDeps();
    const handler = createWebClaimHandler(ctx.deps);
    handler.receive(FIXTURE);
    await Promise.resolve();
    expect(ctx.claimCalls).toEqual([]);

    ctx.signedIn = true;
    ctx.accountReady = true;
    ctx.fireSessionChange();
    await Promise.resolve();
    await Promise.resolve();
    expect(ctx.claimCalls).toEqual([FIXTURE]);
    expect(handler._phase()).toBe('done');
  });

  it('attempts the claim when signed in even before the account is ready', async () => {
    const ctx = makeDeps();
    ctx.signedIn = true;
    ctx.claimResult = cloudError('user_not_ready');
    const handler = createWebClaimHandler(ctx.deps);
    handler.receive(FIXTURE);
    await Promise.resolve();
    await Promise.resolve();
    expect(ctx.claimCalls).toHaveLength(1);
    expect(ctx.scheduled).toHaveLength(1);
  });

  it('claims after the account becomes ready with no session event', async () => {
    const ctx = makeDeps();
    ctx.signedIn = true;
    ctx.claimResult = cloudError('user_not_ready');
    const handler = createWebClaimHandler(ctx.deps);
    handler.receive(FIXTURE);
    await Promise.resolve();
    await Promise.resolve();
    expect(ctx.claimCalls).toHaveLength(1);

    ctx.accountReady = true;
    ctx.claimResult = true;
    await ctx.runScheduled();
    expect(ctx.claimCalls).toHaveLength(2);
    expect(handler._phase()).toBe('done');
  });

  it('deduplicates the same value received twice', async () => {
    const ctx = makeDeps();
    ctx.signedIn = true;
    ctx.accountReady = true;
    const handler = createWebClaimHandler(ctx.deps);
    handler.receive(FIXTURE);
    handler.receive(FIXTURE);
    await Promise.resolve();
    await Promise.resolve();
    expect(ctx.claimCalls).toEqual([FIXTURE]);
  });

  it('ignores a second different value while the first is pending', async () => {
    const ctx = makeDeps();
    ctx.signedIn = true;
    ctx.accountReady = true;
    const handler = createWebClaimHandler(ctx.deps);
    handler.receive(FIXTURE);
    handler.receive('b'.repeat(64));
    await Promise.resolve();
    await Promise.resolve();
    expect(ctx.claimCalls).toEqual([FIXTURE]);
    expect(handler._claimToken()).toBeUndefined();
  });

  it('accepts a new value after the first completes and sign-out clears state', async () => {
    const ctx = makeDeps();
    ctx.signedIn = true;
    ctx.accountReady = true;
    ctx.claimResult = false;
    const handler = createWebClaimHandler(ctx.deps);
    handler.receive(FIXTURE);
    await Promise.resolve();
    await Promise.resolve();
    expect(handler._phase()).toBe('done');

    handler.notifySignOut();
    expect(handler._claimToken()).toBeUndefined();
    expect(handler._phase()).toBe('idle');

    const second = 'b'.repeat(64);
    ctx.claimResult = true;
    handler.receive(second);
    await Promise.resolve();
    await Promise.resolve();
    expect(ctx.claimCalls).toEqual([FIXTURE, second]);
  });

  it('retries user_not_ready with backoff', async () => {
    const ctx = makeDeps();
    ctx.signedIn = true;
    ctx.accountReady = true;
    ctx.claimResult = cloudError('user_not_ready');
    const handler = createWebClaimHandler(ctx.deps);
    handler.receive(FIXTURE);
    await Promise.resolve();
    await Promise.resolve();
    expect(ctx.claimCalls).toHaveLength(1);
    expect(ctx.scheduled).toHaveLength(1);
    expect(ctx.scheduled[0]!.delay).toBe(1_000);

    ctx.claimResult = cloudError('user_not_ready');
    await ctx.runScheduled();
    expect(ctx.claimCalls).toHaveLength(2);
    expect(ctx.scheduled).toHaveLength(1);
    expect(ctx.scheduled[0]!.delay).toBe(2_000);
  });

  it('retries unauthenticated with backoff', async () => {
    const ctx = makeDeps();
    ctx.signedIn = true;
    ctx.accountReady = true;
    ctx.claimResult = cloudError('unauthenticated');
    const handler = createWebClaimHandler(ctx.deps);
    handler.receive(FIXTURE);
    await Promise.resolve();
    await Promise.resolve();
    expect(ctx.claimCalls).toHaveLength(1);
    expect(ctx.scheduled).toHaveLength(1);
  });

  it('retries network errors with backoff', async () => {
    const ctx = makeDeps();
    ctx.signedIn = true;
    ctx.accountReady = true;
    ctx.claimResult = new Error('Network error');
    const handler = createWebClaimHandler(ctx.deps);
    handler.receive(FIXTURE);
    await Promise.resolve();
    await Promise.resolve();
    expect(ctx.claimCalls).toHaveLength(1);
    expect(ctx.scheduled).toHaveLength(1);
  });

  it('stops on false result', async () => {
    const ctx = makeDeps();
    ctx.signedIn = true;
    ctx.accountReady = true;
    ctx.claimResult = false;
    const handler = createWebClaimHandler(ctx.deps);
    handler.receive(FIXTURE);
    await Promise.resolve();
    await Promise.resolve();
    expect(ctx.claimCalls).toHaveLength(1);
    expect(handler._phase()).toBe('done');
    expect(ctx.scheduled).toHaveLength(0);
  });

  it('stops on true result', async () => {
    const ctx = makeDeps();
    ctx.signedIn = true;
    ctx.accountReady = true;
    ctx.claimResult = true;
    const handler = createWebClaimHandler(ctx.deps);
    handler.receive(FIXTURE);
    await Promise.resolve();
    await Promise.resolve();
    expect(ctx.claimCalls).toHaveLength(1);
    expect(handler._phase()).toBe('done');
    expect(handler._claimToken()).toBeUndefined();
    expect(ctx.scheduled).toHaveLength(0);
  });

  it.each([
    'wrong_client',
    'account_deleted',
    'no_organization',
    'forbidden',
    'invalid_client_build',
    'update_required',
  ])('stops on final error code: %s', async (code) => {
    const ctx = makeDeps();
    ctx.signedIn = true;
    ctx.accountReady = true;
    ctx.claimResult = cloudError(code);
    const handler = createWebClaimHandler(ctx.deps);
    handler.receive(FIXTURE);
    await Promise.resolve();
    await Promise.resolve();
    expect(handler._phase()).toBe('done');
    expect(ctx.scheduled).toHaveLength(0);
  });

  it('follows the backoff schedule: 1, 2, 4, 8, 16 seconds then 30-second ceiling', async () => {
    const ctx = makeDeps();
    ctx.signedIn = true;
    ctx.accountReady = true;
    ctx.claimResult = cloudError('user_not_ready');
    const handler = createWebClaimHandler(ctx.deps);
    handler.receive(FIXTURE);

    const delays: number[] = [];
    for (let i = 0; i < 8; i++) {
      await Promise.resolve();
      await Promise.resolve();
      if (ctx.scheduled.length === 0) break;
      delays.push(ctx.scheduled[ctx.scheduled.length - 1]!.delay);
      await ctx.runScheduled();
    }
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
  });

  it('stops retrying when the value is about one hour old', async () => {
    const ctx = makeDeps();
    ctx.signedIn = true;
    ctx.accountReady = true;
    ctx.claimResult = cloudError('user_not_ready');
    const handler = createWebClaimHandler(ctx.deps);
    handler.receive(FIXTURE);
    await Promise.resolve();
    await Promise.resolve();
    expect(ctx.scheduled).toHaveLength(1);

    ctx.time = 60 * 60 * 1000;
    await ctx.runScheduled();
    expect(handler._phase()).toBe('done');
  });

  it('never has more than one pending retry at a time', async () => {
    const ctx = makeDeps();
    ctx.signedIn = true;
    ctx.accountReady = true;
    ctx.claimResult = cloudError('user_not_ready');
    const handler = createWebClaimHandler(ctx.deps);
    handler.receive(FIXTURE);
    await Promise.resolve();
    await Promise.resolve();
    expect(ctx.scheduled.filter((s) => !s.cancelled)).toHaveLength(1);

    ctx.fireSessionChange();
    await Promise.resolve();
    await Promise.resolve();
    const active = ctx.scheduled.filter((s) => !s.cancelled);
    expect(active.length).toBeLessThanOrEqual(1);
  });

  it('does not log the claim value', async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
    expect(source).not.toContain('console.');
    expect(source).not.toMatch(/\blog\(/);
    expect(source).not.toMatch(/logger\b/);
  });

  it('cleans up the session listener on dispose', () => {
    const ctx = makeDeps();
    const handler = createWebClaimHandler(ctx.deps);
    handler.receive(FIXTURE);
    expect(ctx.sessionListeners.size).toBe(1);
    handler.dispose();
    expect(ctx.sessionListeners.size).toBe(0);
  });

  it('cancels scheduled retry on dispose', async () => {
    const ctx = makeDeps();
    ctx.signedIn = true;
    ctx.accountReady = true;
    ctx.claimResult = cloudError('user_not_ready');
    const handler = createWebClaimHandler(ctx.deps);
    handler.receive(FIXTURE);
    await Promise.resolve();
    await Promise.resolve();
    expect(ctx.scheduled).toHaveLength(1);
    handler.dispose();
    expect(ctx.scheduled[0]!.cancelled).toBe(true);
  });

  it('succeeds after retrying a transient error from the cloud', async () => {
    const ctx = makeDeps();
    ctx.signedIn = true;
    ctx.accountReady = true;
    ctx.claimResult = cloudError('user_not_ready');
    const handler = createWebClaimHandler(ctx.deps);
    handler.receive(FIXTURE);
    await Promise.resolve();
    await Promise.resolve();
    expect(ctx.claimCalls).toHaveLength(1);

    ctx.claimResult = true;
    await ctx.runScheduled();
    expect(ctx.claimCalls).toHaveLength(2);
    expect(handler._phase()).toBe('done');
  });

  it('clears the value on sign-out so a later value for another account is accepted', async () => {
    const ctx = makeDeps();
    ctx.signedIn = true;
    ctx.claimResult = cloudError('user_not_ready');
    const handler = createWebClaimHandler(ctx.deps);
    handler.receive(FIXTURE);
    await Promise.resolve();
    await Promise.resolve();
    expect(ctx.claimCalls).toHaveLength(1);

    handler.notifySignOut();
    expect(handler._claimToken()).toBeUndefined();
    expect(handler._phase()).toBe('idle');

    const second = 'b'.repeat(64);
    ctx.claimResult = true;
    ctx.accountReady = true;
    handler.receive(second);
    await Promise.resolve();
    await Promise.resolve();
    expect(ctx.claimCalls).toEqual([FIXTURE, second]);
    expect(handler._phase()).toBe('done');
  });
});
