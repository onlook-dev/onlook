import { describe, expect, it } from 'bun:test';
import { buildRateLimitWindow, rateLimitWindow, rateLimitWindows } from './rate-limits.js';

describe('Claude window builder', () => {
  it('leaves missing utilization absent, never zero', () => {
    expect(rateLimitWindow({ rateLimitType: 'five_hour', status: 'allowed' })).toEqual({ kind: 'five_hour', status: 'allowed' });
    expect(rateLimitWindow({ status: 'allowed' })).toBeUndefined();
  });

  it('uses one reset parser for ISO, epoch seconds and millisecond-scale inputs', () => {
    for (const resetsAt of ['2030-01-02T12:00:00Z', 1_893_585_600, 1_893_585_600_000]) {
      expect(buildRateLimitWindow({ kind: 'five_hour', resetsAt }, 'percent')?.resetsAt).toBe(1_893_585_600);
    }
    for (const resetsAt of [null, undefined, 'invalid', Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(buildRateLimitWindow({ kind: 'five_hour', resetsAt }, 'percent')).toEqual({ kind: 'five_hour' });
    }
  });

  it('clamps percentages and omits invalid numbers and status', () => {
    for (const [utilization, expected] of [[-2, 0], [32, 32], [120, 100]] as const) {
      expect(buildRateLimitWindow({ kind: 'seven_day', utilization }, 'percent')?.usedPercent).toBe(expected);
    }
    expect(buildRateLimitWindow({ kind: 'seven_day', utilization: Number.NaN, status: 'other' }, 'percent')).toEqual({ kind: 'seven_day' });
  });

  it('includes overage status and resets even without a primary window', () => {
    expect(rateLimitWindows({ overageStatus: 'rejected', overageResetsAt: 1_900_000_000 })).toEqual([{ kind: 'overage', status: 'rejected', resetsAt: 1_900_000_000 }]);
  });
});
