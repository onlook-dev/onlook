import type { RateLimitWindow } from '@studio/events';
import { num, str } from './coerce.js';

function resetInstant(value: unknown): number | undefined {
  if (typeof value === 'string') {
    const instant = Date.parse(value) / 1000;
    return Number.isFinite(instant) ? instant : undefined;
  }
  const instant = num(value);
  if (instant === undefined) return undefined;
  return instant >= 1e11 ? Math.floor(instant / 1000) : instant;
}

export function buildRateLimitWindow(reading: {
  kind: unknown;
  utilization?: unknown;
  resetsAt?: unknown;
  status?: unknown;
  label?: unknown;
  windowDurationMins?: unknown;
}, unit: 'percent' | 'fraction'): RateLimitWindow | undefined {
  const kind = str(reading.kind);
  if (kind === undefined) return undefined;
  const utilization = num(reading.utilization);
  const usedPercent = utilization === undefined ? undefined : Math.min(100, Math.max(0, utilization * (unit === 'fraction' ? 100 : 1)));
  const resetsAt = resetInstant(reading.resetsAt);
  const status = reading.status;
  const label = str(reading.label);
  const windowDurationMins = num(reading.windowDurationMins);
  return {
    kind,
    ...(usedPercent === undefined ? {} : { usedPercent }),
    ...(resetsAt === undefined ? {} : { resetsAt }),
    ...(label === undefined ? {} : { label }),
    ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
    ...(status === 'allowed' || status === 'allowed_warning' || status === 'rejected' ? { status } : {}),
  };
}

export function rateLimitWindow(info: Record<string, unknown>): RateLimitWindow | undefined {
  return buildRateLimitWindow({ kind: info['rateLimitType'], utilization: info['utilization'], resetsAt: info['resetsAt'], status: info['status'] }, 'fraction');
}

export function rateLimitWindows(info: Record<string, unknown>): RateLimitWindow[] {
  const window = rateLimitWindow(info);
  const overage = info['overageStatus'] === undefined ? undefined : buildRateLimitWindow({ kind: 'overage', status: info['overageStatus'], resetsAt: info['overageResetsAt'] }, 'percent');
  return [...(window === undefined ? [] : [window]), ...(overage === undefined ? [] : [overage])];
}
