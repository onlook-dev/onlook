import type { Query, SDKControlGetUsageResponse } from '@anthropic-ai/claude-agent-sdk';
import type { RateLimitAvailability, RateLimitSnapshot, RateLimitWindow } from '@studio/events';
import { buildRateLimitWindow, rateLimitWindows } from './rate-limits.js';

type UsageResponse = Pick<SDKControlGetUsageResponse, 'rate_limits_available' | 'rate_limits'>;
type UsageQuery = Partial<Pick<Query, 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET'>>;
type ReadState =
  | { phase: 'idle'; nextOwner: number }
  | { phase: 'reading' | 'superseded'; nextOwner: number; owner: number; completion: Promise<void> }
  | { phase: 'closed'; nextOwner: number };

export function claudePlanWindows(response: UsageResponse): RateLimitWindow[] {
  if (!response.rate_limits_available || response.rate_limits === null) return [];
  return Object.entries(response.rate_limits).flatMap(([kind, window]) => {
    if (kind === 'extra_usage') return [];
    if (kind === 'model_scoped') return (response.rate_limits?.model_scoped ?? []).flatMap((model) => {
      const built = buildRateLimitWindow({ kind: `model_scoped:${model.display_name}`, label: model.display_name, utilization: model.utilization, resetsAt: model.resets_at, windowDurationMins: 10080 }, 'percent');
      return built === undefined ? [] : [built];
    });
    if (window === null || typeof window !== 'object' || !('utilization' in window)) return [];
    const built = buildRateLimitWindow({ kind, utilization: window.utilization, resetsAt: 'resets_at' in window ? window.resets_at : undefined }, 'percent');
    return built === undefined ? [] : [built];
  });
}

export class ClaudePlanUsage {
  private state: ReadState = { phase: 'idle', nextOwner: 1 };
  private readonly windows = new Map<string, RateLimitWindow>();
  private readonly query: UsageQuery;
  private readonly publish: (update: RateLimitSnapshot) => void;

  constructor(query: UsageQuery, publish: (update: RateLimitSnapshot) => void) {
    this.query = query;
    this.publish = publish;
  }

  refresh(): Promise<void> {
    if (this.state.phase === 'closed') return Promise.resolve();
    if (this.state.phase !== 'idle') return this.state.completion;
    const read = this.query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
    if (typeof read !== 'function') {
      this.emit('unsupported');
      return Promise.resolve();
    }
    const owner = this.state.nextOwner;
    const completion = Promise.resolve().then(() => this.state.phase === 'closed' ? undefined : read.call(this.query, { skipBehaviors: true })).then(
      (response) => this.settle(owner, response),
      () => this.settle(owner),
    );
    this.state = { phase: 'reading', owner, nextOwner: owner + 1, completion };
    return completion;
  }

  acceptEvent(info: Record<string, unknown>): void {
    if (this.state.phase === 'closed') return;
    const windows = rateLimitWindows(info);
    if (windows.length === 0) return;
    if (this.state.phase === 'reading') this.state = { ...this.state, phase: 'superseded' };
    this.merge(windows);
    this.emit('available');
  }

  close(): void {
    this.state = { phase: 'closed', nextOwner: this.state.nextOwner };
  }

  private settle(owner: number, response?: UsageResponse): void {
    if (this.state.phase === 'closed' || this.state.phase === 'idle' || this.state.owner !== owner) return;
    const phase = this.state.phase;
    this.state = { phase: 'idle', nextOwner: this.state.nextOwner };
    if (phase === 'superseded') return;
    if (response === undefined) this.emit('read_failed');
    else if (!response.rate_limits_available || response.rate_limits === null) this.emit('account_unavailable');
    else {
      const models = response.rate_limits.model_scoped;
      if (models !== undefined) {
        const kinds = new Set(models.map((model) => `model_scoped:${model.display_name}`));
        for (const kind of this.windows.keys()) if (kind.startsWith('model_scoped:') && !kinds.has(kind)) this.windows.delete(kind);
      }
      this.merge(claudePlanWindows(response));
      this.emit('available');
    }
  }

  private merge(windows: RateLimitWindow[]): void {
    for (const window of windows) {
      const held = this.windows.get(window.kind);
      if (held?.resetsAt !== undefined && window.resetsAt !== undefined && window.resetsAt > held.resetsAt) {
        const { status: _oldStatus, usedPercent: _oldPercent, ...metadata } = held;
        this.windows.set(window.kind, { ...metadata, ...window });
      } else this.windows.set(window.kind, { ...held, ...window });
    }
  }

  private emit(availability: RateLimitAvailability): void {
    this.publish({ windows: [...this.windows.values()], availability });
  }
}
