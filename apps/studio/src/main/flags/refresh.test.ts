import { afterEach, beforeEach, expect, test } from 'bun:test';
import { flagOn, followFirstSignedInRead, primeFlags, resetFlagsForTesting, whenFlagOn } from './index.js';
import { createFlagRefresh, type FlagAnswers } from './refresh.js';

const interval = 60_000;
beforeEach(resetFlagsForTesting);
afterEach(resetFlagsForTesting);

function fixture(timeoutMs?: number) {
  let cached: FlagAnswers = { 'cloud-mcp': false };
  let now = 0;
  const requests: { signal: AbortSignal; finish(value: FlagAnswers | undefined): void; fail(error: Error): void }[] = [];
  const provider = {
    flag: (key: keyof FlagAnswers) => cached[key],
    refreshFlags(signal: AbortSignal): Promise<FlagAnswers | undefined> {
      return new Promise((resolve, reject) => {
        requests.push({ signal, finish(value) { if (!signal.aborted && value !== undefined) cached = value; resolve(value); }, fail: reject });
      });
    },
  };
  primeFlags(provider.flag);
  const broadcasts: unknown[] = [];
  const refresh = createFlagRefresh(provider, (change) => broadcasts.push(change.flags), { now: () => now, timeoutMs })!;
  const nextWindow = (): void => { now += interval; };
  return { provider, requests, broadcasts, refresh, nextWindow };
}

test('enables a cached-off flag live and initializes its surface once', async () => {
  const { requests, broadcasts, refresh, nextWindow } = fixture();
  let setups = 0;
  whenFlagOn('cloud-mcp', () => { setups++; });
  const read = refresh.request();
  requests[0]!.finish({ 'cloud-mcp': true });
  await read;
  expect(flagOn('cloud-mcp')).toBe(true);
  expect(setups).toBe(1);
  expect(broadcasts).toEqual([expect.objectContaining({ cloudMcp: true })]);
  nextWindow();
  const repeated = refresh.request();
  requests[1]!.finish({ 'cloud-mcp': true });
  await repeated;
  expect(setups).toBe(1);
  expect(broadcasts).toHaveLength(1);
});

test('defers a flag disable until the next launch', async () => {
  const { provider, requests, broadcasts, refresh, nextWindow } = fixture();
  const enable = refresh.request();
  requests[0]!.finish({ 'cloud-mcp': true });
  await enable;
  nextWindow();
  const disable = refresh.request();
  requests[1]!.finish({ 'cloud-mcp': false });
  await disable;
  expect(flagOn('cloud-mcp')).toBe(true);
  expect(broadcasts).toHaveLength(1);
  resetFlagsForTesting();
  primeFlags(provider.flag);
  expect(flagOn('cloud-mcp')).toBe(false);
});

test('keeps the last good flags on rejection and no answer and can recover', async () => {
  const { requests, broadcasts, refresh, nextWindow } = fixture();
  const enable = refresh.request();
  requests[0]!.finish({ 'cloud-mcp': true });
  await enable;
  nextWindow();
  const failed = refresh.request();
  requests[1]!.fail(new Error('unavailable'));
  await failed;
  nextWindow();
  const missing = refresh.request();
  requests[2]!.finish(undefined);
  await missing;
  expect(flagOn('cloud-mcp')).toBe(true);
  expect(flagOn('preview-window')).toBe(false);
  expect(broadcasts).toHaveLength(1);
  nextWindow();
  const recovered = refresh.request();
  requests[3]!.finish({ 'preview-window': true });
  await recovered;
  expect(flagOn('cloud-mcp')).toBe(true);
  expect(flagOn('preview-window')).toBe(true);
  expect(broadcasts).toHaveLength(2);
});

test('preserves launch pinning and first sign-in for a provider without refresh', () => {
  let cached: FlagAnswers = { connectors: false };
  let accountRead: (() => void) | undefined;
  const provider = {
    flag: (key: keyof FlagAnswers) => cached[key],
    onFlagsRead(listener: (scope: 'account') => void) { accountRead = () => listener('account'); },
  };
  primeFlags(provider.flag);
  followFirstSignedInRead(provider, () => {});
  expect(createFlagRefresh(provider, () => {})).toBeUndefined();
  cached = { connectors: true, 'cloud-mcp': true };
  accountRead?.();
  expect(flagOn('connectors')).toBe(false);
  expect(flagOn('cloud-mcp')).toBe(true);
});

test('coalesces focus bursts and rejects results after account change and shutdown', async () => {
  const { requests, refresh, nextWindow } = fixture();
  const oldAccount = refresh.request();
  await refresh.request();
  expect(requests).toHaveLength(1);
  refresh.accountChanged();
  expect(requests[0]!.signal.aborted).toBe(true);
  await refresh.request();
  expect(requests).toHaveLength(1);
  nextWindow();
  const currentAccount = refresh.request();
  requests[0]!.finish({ 'cloud-mcp': true });
  await oldAccount;
  expect(flagOn('cloud-mcp')).toBe(false);
  refresh.stop();
  expect(requests[1]!.signal.aborted).toBe(true);
  requests[1]!.finish({ 'cloud-mcp': true });
  await currentAccount;
  nextWindow();
  await refresh.request();
  expect(requests).toHaveLength(2);
  expect(flagOn('cloud-mcp')).toBe(false);
});

test('releases a timed-out read and ignores its late answer', async () => {
  const { requests, refresh, nextWindow } = fixture(0);
  const slow = refresh.request();
  await Bun.sleep(10);
  expect(requests[0]!.signal.aborted).toBe(true);
  nextWindow();
  const current = refresh.request();
  requests[0]!.finish({ 'cloud-mcp': true });
  await slow;
  expect(flagOn('cloud-mcp')).toBe(false);
  requests[1]!.finish({ 'cloud-mcp': true });
  await current;
  expect(flagOn('cloud-mcp')).toBe(true);
});

test('keeps a flag off after its live setup fails, even on another enable', async () => {
  const { requests, refresh, nextWindow } = fixture();
  whenFlagOn('cloud-mcp', () => { throw new Error('setup failed'); });
  const first = refresh.request();
  requests[0]!.finish({ 'cloud-mcp': true });
  await first;
  expect(flagOn('cloud-mcp')).toBe(false);
  nextWindow();
  const repeat = refresh.request();
  requests[1]!.finish({ 'cloud-mcp': true });
  await repeat;
  expect(flagOn('cloud-mcp')).toBe(false);
});
