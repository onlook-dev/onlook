import type { Query, SDKControlGetUsageResponse } from '@anthropic-ai/claude-agent-sdk';
import type { RateLimitWindow } from '@studio/events';
import { num } from './coerce.js';

type UsageResponse = Pick<SDKControlGetUsageResponse, 'rate_limits_available' | 'rate_limits'>;
type UsageQuery = Partial<Pick<Query, 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET'>>;
type ReadState = { phase: 'idle' } | { phase: 'pending'; owner: number } | { phase: 'closed' };

export function claudePlanWindows(response: UsageResponse): RateLimitWindow[] {
  if (!response.rate_limits_available || response.rate_limits === null) return [];
  return Object.entries(response.rate_limits).flatMap(([kind, window]) => {
    if (kind === 'extra_usage') return [];
    if (window === null || typeof window !== 'object' || !('utilization' in window)) return [];
    const percent = num(window.utilization);
    const resetsAt = 'resets_at' in window && typeof window.resets_at === 'string' ? Date.parse(window.resets_at) / 1000 : undefined;
    return [{
      kind,
      ...(percent === undefined ? {} : { usedPercent: Math.min(100, Math.max(0, percent)) }),
      ...(resetsAt !== undefined && Number.isFinite(resetsAt) ? { resetsAt } : {}),
    }];
  });
}

export class ClaudePlanUsage {
  private state: ReadState = { phase: 'idle' };
  private nextOwner = 0;
  private readonly query: UsageQuery;
  private readonly publish: (windows: RateLimitWindow[]) => void;

  constructor(query: UsageQuery, publish: (windows: RateLimitWindow[]) => void) {
    this.query = query;
    this.publish = publish;
  }

  async refresh(): Promise<void> {
    if (this.state.phase === 'closed') return;
    const read = this.query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
    if (typeof read !== 'function') return;
    const owner = ++this.nextOwner;
    this.state = { phase: 'pending', owner };
    try {
      const response = await read.call(this.query, { skipBehaviors: true });
      if (!this.owns(owner)) return;
      const windows = claudePlanWindows(response);
      this.publish(windows);
    } catch {
      return;
    } finally {
      if (this.owns(owner)) this.state = { phase: 'idle' };
    }
  }

  invalidate(): void {
    if (this.state.phase !== 'closed') this.state = { phase: 'idle' };
  }

  close(): void {
    this.state = { phase: 'closed' };
  }

  private owns(owner: number): boolean {
    return this.state.phase === 'pending' && this.state.owner === owner;
  }
}
