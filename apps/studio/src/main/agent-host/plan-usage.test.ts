import { describe, expect, it } from 'bun:test';
import type { SDKControlGetUsageResponse } from '@anthropic-ai/claude-agent-sdk';
import { rateLimitHit } from '@studio/events';
import { ClaudePlanUsage, claudePlanWindows } from './plan-usage.js';

const RESPONSE = {
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 32, resets_at: '2030-01-02T12:00:00Z' },
    seven_day: { utilization: 7, resets_at: '2030-01-07T12:00:00Z' },
  },
} as SDKControlGetUsageResponse;
type UsageUpdate = Parameters<ConstructorParameters<typeof ClaudePlanUsage>[1]>[0];
const EMAIL = 'plan-usage@example.test';
const accountInfo = async () => ({ email: EMAIL });

function deferred() {
  let resolve!: (response: SDKControlGetUsageResponse) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<SDKControlGetUsageResponse>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function harness(read?: () => Promise<SDKControlGetUsageResponse>) {
  const updates: UsageUpdate[] = [];
  const reader = new ClaudePlanUsage({ accountInfo, ...(read === undefined ? {} : { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: read }) }, (update) => updates.push(update), () => {}, { persist: false });
  await reader.verifyAccount();
  return { reader, updates };
}

describe('Claude plan usage', () => {
  it('never reads or publishes quota when Claude account identity cannot be verified', async () => {
    const updates: UsageUpdate[] = [];
    const accounts: (string | null)[] = [];
    let reads = 0;
    const reader = new ClaudePlanUsage({
      accountInfo: async () => { throw new Error('No account'); },
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => { reads += 1; return RESPONSE; },
    }, (update) => updates.push(update), (account) => accounts.push(account), { persist: false });
    await reader.refresh();
    reader.acceptEvent({ rateLimitType: 'five_hour', utilization: 32 });
    expect(reads).toBe(0);
    expect(updates).toEqual([]);
    expect(accounts).toEqual([null]);
  });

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

  it('keeps weekly apps and named model-scoped rows but excludes billing metadata', () => {
    expect(claudePlanWindows({ rate_limits_available: true, rate_limits: {
      seven_day_oauth_apps: { utilization: 12, resets_at: null },
      model_scoped: [{ display_name: 'Model A', utilization: 43, resets_at: '2030-01-07T12:00:00Z' }, { display_name: 'Model B', utilization: null, resets_at: null }],
      extra_usage: { is_enabled: true, monthly_limit: 50, used_credits: 10, utilization: 20 },
    } })).toEqual([
      { kind: 'seven_day_oauth_apps', usedPercent: 12 },
      { kind: 'model_scoped:Model A', label: 'Model A', usedPercent: 43, resetsAt: Date.parse('2030-01-07T12:00:00Z') / 1000, windowDurationMins: 10080 },
      { kind: 'model_scoped:Model B', label: 'Model B', windowDurationMins: 10080 },
    ]);
  });

  it('uses the existing query and skips transcript scanning', async () => {
    const published: UsageUpdate[] = [];
    const requests: unknown[] = [];
    const reader = new ClaudePlanUsage({ accountInfo, usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async (options) => {
      requests.push(options);
      return RESPONSE;
    } }, (windows) => published.push(windows), () => {}, { persist: false });
    await reader.refresh();
    expect(requests).toEqual([{ skipBehaviors: true }]);
    expect(published).toEqual([{ account: expect.any(String), windows: claudePlanWindows(RESPONSE), availability: 'available' }]);
  });

  it('reuses a reading owner and permits a new read after settlement', async () => {
    const pending = deferred();
    let reads = 0;
    const { reader, updates } = await harness(() => { reads += 1; return pending.promise; });
    const first = reader.refresh();
    expect(reader.refresh()).toBe(first);
    await Promise.resolve();
    expect(reads).toBe(1);
    pending.resolve(RESPONSE);
    await first;
    expect(updates).toHaveLength(1);
    await reader.refresh();
    expect(reads).toBe(2);
  });

  for (const outcome of ['success', 'failure'] as const) {
    it(`discards a superseded ${outcome}, coalesces refresh, and returns to idle`, async () => {
      const pending = deferred();
      let reads = 0;
      const { reader, updates } = await harness(() => { reads += 1; return reads === 1 ? pending.promise : Promise.resolve(RESPONSE); });
      const reading = reader.refresh();
      reader.acceptEvent({ rateLimitType: 'five_hour', status: 'rejected' });
      reader.acceptEvent({ rateLimitType: 'overage', status: 'allowed' });
      expect(reader.refresh()).toBe(reading);
      if (outcome === 'success') pending.resolve(RESPONSE);
      else pending.reject(new Error('Read refused'));
      await reading;
      expect(updates).toHaveLength(2);
      expect(updates.at(-1)?.windows).toEqual([{ kind: 'five_hour', status: 'rejected' }, { kind: 'overage', status: 'allowed' }]);
      await reader.refresh();
      expect(reads).toBe(2);
      expect(updates.at(-1)?.windows).toContainEqual({ kind: 'five_hour', usedPercent: 32, resetsAt: Date.parse('2030-01-02T12:00:00Z') / 1000, status: 'rejected' });
    });
  }

  for (const order of ['snapshot-first', 'event-first'] as const) {
    it(`preserves status and overage across full merged publications, ${order}`, async () => {
      const { reader, updates } = await harness(async () => RESPONSE);
      const event = () => reader.acceptEvent({ rateLimitType: 'five_hour', utilization: 0.9, status: 'rejected', overageStatus: 'rejected', overageResetsAt: 1_890_000_000 });
      if (order === 'snapshot-first') { await reader.refresh(); event(); }
      else { event(); await reader.refresh(); }
      const windows = updates.at(-1)!.windows;
      expect(windows).toHaveLength(3);
      expect(windows).toContainEqual({ kind: 'five_hour', usedPercent: 32, resetsAt: Date.parse('2030-01-02T12:00:00Z') / 1000, status: 'rejected' });
      expect(windows).toContainEqual({ kind: 'overage', status: 'rejected', resetsAt: 1_890_000_000 });
      expect(rateLimitHit(windows, 1_800_000_000)).toEqual({ window: 'session', resetsAt: Date.parse('2030-01-02T12:00:00Z') / 1000 });
      await reader.refresh();
      expect(updates.at(-1)?.windows).toEqual(windows);
      reader.acceptEvent({ rateLimitType: 'five_hour', utilization: 90, status: 'allowed' });
      expect(updates.at(-1)?.windows.find((window) => window.kind === 'five_hour')).toMatchObject({ status: 'allowed', usedPercent: 32 });
    });
  }

  it('ignores an unrecognized event without superseding the read', async () => {
    const pending = deferred();
    const { reader, updates } = await harness(() => pending.promise);
    const reading = reader.refresh();
    reader.acceptEvent({});
    pending.resolve(RESPONSE);
    await reading;
    expect(updates).toEqual([{ account: expect.any(String), windows: claudePlanWindows(RESPONSE), availability: 'available' }]);
  });

  it('does not carry an expired rejection into the next allowance window', async () => {
    const { reader, updates } = await harness(async () => ({ ...RESPONSE, rate_limits: { five_hour: { utilization: 4, resets_at: new Date(3_000_000).toISOString() } } }));
    reader.acceptEvent({ rateLimitType: 'five_hour', status: 'rejected', resetsAt: 1000 });
    await reader.refresh();
    const windows = updates.at(-1)!.windows;
    expect(windows).toEqual([{ kind: 'five_hour', resetsAt: 3000, usedPercent: 4 }]);
    expect(rateLimitHit(windows, 2000)).toEqual({ window: 'unknown' });
  });

  it('keeps the read percentage when an event advances the reset and status', async () => {
    const { reader, updates } = await harness(async () => ({ ...RESPONSE, rate_limits: { five_hour: { utilization: 32, resets_at: new Date(1_000_000).toISOString() } } }));
    await reader.refresh();
    reader.acceptEvent({ rateLimitType: 'five_hour', utilization: 99, status: 'rejected', resetsAt: 3000 });
    expect(updates.at(-1)?.windows).toEqual([{ kind: 'five_hour', usedPercent: 32, status: 'rejected', resetsAt: 3000 }]);
    reader.acceptEvent({ rateLimitType: 'five_hour', status: 'allowed', resetsAt: 4000 });
    expect(updates.at(-1)?.windows).toEqual([{ kind: 'five_hour', usedPercent: 32, status: 'allowed', resetsAt: 4000 }]);
  });

  it('keeps an absent read percentage absent instead of falling back to event utilization', async () => {
    const { reader, updates } = await harness(async () => ({ ...RESPONSE, rate_limits: { five_hour: { utilization: null, resets_at: null } } }));
    reader.acceptEvent({ rateLimitType: 'five_hour', utilization: 82, status: 'allowed' });
    await reader.refresh();
    reader.acceptEvent({ rateLimitType: 'five_hour', utilization: 100, status: 'rejected' });
    expect(updates.at(-1)?.windows).toEqual([{ kind: 'five_hour', status: 'rejected' }]);
  });

  it('uses unchanged event utilization only for windows never reported by a read', async () => {
    const { reader, updates } = await harness(async () => RESPONSE);
    await reader.refresh();
    for (const utilization of [0.4, 1, 82, 100, 120, -2]) {
      reader.acceptEvent({ rateLimitType: 'seven_day_opus', utilization, status: 'allowed_warning' });
      expect(updates.at(-1)?.windows.find((window) => window.kind === 'seven_day_opus')).toEqual({ kind: 'seven_day_opus', usedPercent: utilization, status: 'allowed_warning' });
      expect(updates.at(-1)?.windows.find((window) => window.kind === 'five_hour')?.usedPercent).toBe(32);
    }
  });

  it('lets a later read replace the authoritative percentage while retaining event metadata', async () => {
    let utilization: number | null = 32;
    const { reader, updates } = await harness(async () => ({ ...RESPONSE, rate_limits: { five_hour: { utilization, resets_at: null } } }));
    await reader.refresh();
    reader.acceptEvent({ rateLimitType: 'five_hour', utilization: 100, status: 'rejected', overageStatus: 'allowed' });
    utilization = 47;
    await reader.refresh();
    expect(updates.at(-1)?.windows).toEqual([{ kind: 'five_hour', usedPercent: 47, status: 'rejected' }, { kind: 'overage', status: 'allowed' }]);
    utilization = null;
    await reader.refresh();
    expect(updates.at(-1)?.windows[0]).toEqual({ kind: 'five_hour', status: 'rejected' });
  });

  it('distinguishes absent model membership from an explicit list, including empty', async () => {
    let response: SDKControlGetUsageResponse = { ...RESPONSE, rate_limits: { model_scoped: [{ display_name: 'Model A', utilization: 100, resets_at: null }] } };
    const { reader, updates } = await harness(async () => response);
    reader.acceptEvent({ rateLimitType: 'overage', status: 'rejected' });
    await reader.refresh();
    response = RESPONSE;
    await reader.refresh();
    expect(updates.at(-1)?.windows).toContainEqual({ kind: 'model_scoped:Model A', label: 'Model A', usedPercent: 100, windowDurationMins: 10080 });
    response = { ...RESPONSE, rate_limits: { model_scoped: [{ display_name: 'Model B', utilization: 7, resets_at: null }] } };
    await reader.refresh();
    expect(updates.at(-1)?.windows.some((window) => window.kind === 'model_scoped:Model A')).toBe(false);
    response = { ...RESPONSE, rate_limits: { model_scoped: [] } };
    await reader.refresh();
    expect(updates.at(-1)?.windows).toEqual([
      { kind: 'overage', status: 'rejected' }, ...claudePlanWindows(RESPONSE),
    ]);
  });

  it('classifies exhausted model-scoped allowances as weekly', () => {
    const windows = claudePlanWindows({ rate_limits_available: true, rate_limits: { model_scoped: [{ display_name: 'Model A', utilization: 100, resets_at: new Date(3_000_000).toISOString() }] } });
    expect(rateLimitHit(windows, 2000)).toEqual({ window: 'weekly', resetsAt: 3000 });
  });

  for (const utilization of [43, null]) {
    it(`retains read percentage ownership after model removal, with ${utilization} utilization`, async () => {
      let response: SDKControlGetUsageResponse = { ...RESPONSE, rate_limits: { model_scoped: [{ display_name: 'Model A', utilization, resets_at: new Date(1_000_000).toISOString() }] } };
      const { reader, updates } = await harness(async () => response);
      await reader.refresh();
      response = { ...RESPONSE, rate_limits: { model_scoped: [] } };
      await reader.refresh();
      expect(updates.at(-1)?.windows).toEqual([]);
      reader.acceptEvent({ rateLimitType: 'model_scoped:Model A', utilization: 82, status: 'rejected', resetsAt: 3000 });
      expect(updates.at(-1)?.windows).toEqual([{
        kind: 'model_scoped:Model A', label: 'Model A', windowDurationMins: 10080, status: 'rejected', resetsAt: 3000,
        ...(utilization === null ? {} : { usedPercent: utilization }),
      }]);
    });
  }

  it('publishes distinct unsupported, failed-read and unavailable-account outcomes, then recovers', async () => {
    const unsupported = await harness();
    await unsupported.reader.refresh();
    expect(unsupported.updates).toEqual([{ account: expect.any(String), windows: [], availability: 'unsupported' }]);
    let reads = 0;
    const { reader, updates } = await harness(async () => {
      reads += 1;
      if (reads === 1) throw new Error('Read refused');
      if (reads === 2) return { ...RESPONSE, rate_limits_available: false, rate_limits: null };
      return RESPONSE;
    });
    reader.acceptEvent({ rateLimitType: 'overage', status: 'rejected' });
    await reader.refresh();
    await reader.refresh();
    expect(updates.map((update) => update.availability)).toEqual(['available', 'read_failed', 'account_unavailable']);
    expect(updates[1]?.windows).toEqual(updates[0]?.windows);
    expect(updates[2]?.windows).toEqual(updates[0]?.windows);
    await reader.refresh();
    expect(updates.at(-1)?.availability).toBe('available');
    expect(updates.at(-1)?.windows).toHaveLength(3);
  });

  for (const phase of ['idle', 'reading', 'superseded'] as const) {
    for (const outcome of ['success', 'failure'] as const) {
      it(`closes from ${phase} and ignores late ${outcome}, events and refreshes`, async () => {
        const pending = deferred();
        let reads = 0;
        const { reader, updates } = await harness(() => { reads += 1; return pending.promise; });
        const reading = phase === 'idle' ? undefined : reader.refresh();
        if (reading !== undefined) await Promise.resolve();
        if (phase === 'superseded') reader.acceptEvent({ rateLimitType: 'five_hour', status: 'allowed' });
        const count = updates.length;
        reader.close();
        reader.close();
        reader.acceptEvent({ rateLimitType: 'overage', status: 'rejected' });
        await reader.refresh();
        if (reading !== undefined) {
          if (outcome === 'success') pending.resolve(RESPONSE);
          else pending.reject(new Error('Read refused'));
          await reading;
        }
        expect(reads).toBe(phase === 'idle' ? 0 : 1);
        expect(updates).toHaveLength(count);
      });
    }
  }

  it('does not dispatch a read when closed before its scheduled start', async () => {
    let reads = 0;
    const { reader, updates } = await harness(async () => { reads += 1; return RESPONSE; });
    const reading = reader.refresh();
    reader.close();
    await reading;
    expect(reads).toBe(0);
    expect(updates).toEqual([]);
  });
});
