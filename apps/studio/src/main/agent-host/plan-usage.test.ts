import { describe, expect, it } from 'bun:test';
import type { SDKControlGetUsageResponse } from '@anthropic-ai/claude-agent-sdk';
import type { RateLimitWindow } from '@studio/events';
import { ClaudePlanUsage, claudePlanWindows } from './plan-usage.js';

const RESPONSE = {
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 32, resets_at: '2030-01-02T12:00:00Z' },
    seven_day: { utilization: 7, resets_at: '2030-01-07T12:00:00Z' },
  },
} as SDKControlGetUsageResponse;

function deferred() {
  let resolve!: (response: SDKControlGetUsageResponse) => void;
  const promise = new Promise<SDKControlGetUsageResponse>((yes) => { resolve = yes; });
  return { promise, resolve };
}

describe('Claude plan usage', () => {
  it('reads percentage windows and ISO reset times without treating percentages as fractions', () => {
    expect(claudePlanWindows(RESPONSE)).toEqual([
      { kind: 'five_hour', usedPercent: 32, resetsAt: Date.parse('2030-01-02T12:00:00Z') / 1000 },
      { kind: 'seven_day', usedPercent: 7, resetsAt: Date.parse('2030-01-07T12:00:00Z') / 1000 },
    ]);
  });

  it('keeps missing readings absent and clamps reported percentages', () => {
    expect(claudePlanWindows({ rate_limits_available: true, rate_limits: {
      five_hour: { utilization: null, resets_at: 'not a date' },
      seven_day: { utilization: 0, resets_at: null },
      seven_day_opus: { utilization: 120, resets_at: null },
      seven_day_sonnet: { utilization: Number.NaN, resets_at: null },
    } })).toEqual([
      { kind: 'five_hour' }, { kind: 'seven_day', usedPercent: 0 },
      { kind: 'seven_day_opus', usedPercent: 100 }, { kind: 'seven_day_sonnet' },
    ]);
  });

  it('does not invent limits for accounts without subscription readings', () => {
    expect(claudePlanWindows({ rate_limits_available: false, rate_limits: null })).toEqual([]);
    expect(claudePlanWindows({ rate_limits_available: true, rate_limits: { five_hour: null } })).toEqual([]);
    expect(claudePlanWindows({ rate_limits_available: true, rate_limits: {
      extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null },
    } })).toEqual([]);
  });

  it('includes a reported weekly apps allowance without including billing metadata', () => {
    expect(claudePlanWindows({ rate_limits_available: true, rate_limits: {
      seven_day_oauth_apps: { utilization: 12, resets_at: '2030-01-07T12:00:00Z' },
      extra_usage: { is_enabled: true, monthly_limit: 50, used_credits: 10, utilization: 20 },
    } })).toEqual([{ kind: 'seven_day_oauth_apps', usedPercent: 12, resetsAt: Date.parse('2030-01-07T12:00:00Z') / 1000 }]);
  });

  it('uses the existing query and skips transcript scanning', async () => {
    const published: RateLimitWindow[][] = [];
    const requests: unknown[] = [];
    const reader = new ClaudePlanUsage({ usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async (options) => {
      requests.push(options);
      return RESPONSE;
    } }, (windows) => published.push(windows));
    await reader.refresh();
    expect(requests).toEqual([{ skipBehaviors: true }]);
    expect(published).toEqual([claudePlanWindows(RESPONSE)]);
  });

  it('ignores a superseded result', async () => {
    const first = deferred();
    const second = deferred();
    const pending = [first, second];
    const published: RateLimitWindow[][] = [];
    const reader = new ClaudePlanUsage({ usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () => pending.shift()!.promise }, (windows) => published.push(windows));
    const oldRead = reader.refresh();
    const currentRead = reader.refresh();
    second.resolve(RESPONSE);
    await currentRead;
    first.resolve({ ...RESPONSE, rate_limits: { five_hour: { utilization: 1, resets_at: null } } });
    await oldRead;
    expect(published).toEqual([claudePlanWindows(RESPONSE)]);
  });

  it('does not overwrite a newer streamed event and permits a later refresh', async () => {
    const pending = deferred();
    const published: RateLimitWindow[][] = [];
    const reader = new ClaudePlanUsage({ usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () => pending.promise }, (windows) => published.push(windows));
    const reading = reader.refresh();
    reader.invalidate();
    pending.resolve(RESPONSE);
    await reading;
    expect(published).toEqual([]);
    await reader.refresh();
    expect(published).toEqual([claudePlanWindows(RESPONSE)]);
  });

  it('discards a response after close and never starts another request', async () => {
    const pending = deferred();
    const published: RateLimitWindow[][] = [];
    let reads = 0;
    const reader = new ClaudePlanUsage({ usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () => { reads += 1; return pending.promise; } }, (windows) => published.push(windows));
    const reading = reader.refresh();
    reader.close();
    pending.resolve(RESPONSE);
    await reading;
    await reader.refresh();
    expect(reads).toBe(1);
    expect(published).toEqual([]);
  });

  it('tolerates an unsupported method, unsupported account, and a refused read, then recovers', async () => {
    const published: RateLimitWindow[][] = [];
    const publish = (windows: RateLimitWindow[]) => { published.push(windows); };
    await new ClaudePlanUsage({}, publish).refresh();
    let reads = 0;
    const reader = new ClaudePlanUsage({ usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
      reads += 1;
      if (reads === 1) throw new Error('Unavailable');
      if (reads === 2) return { ...RESPONSE, rate_limits_available: false, rate_limits: null };
      return RESPONSE;
    } }, publish);
    await reader.refresh();
    await reader.refresh();
    expect(published).toEqual([[]]);
    await reader.refresh();
    expect(published).toEqual([[], claudePlanWindows(RESPONSE)]);
  });
});
