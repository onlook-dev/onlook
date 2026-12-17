import type { Query, SDKControlGetUsageResponse } from '@anthropic-ai/claude-agent-sdk';
import type { RateLimitAvailability, RateLimitSnapshot, RateLimitWindow } from '@studio/events';
import { randomUUID } from 'node:crypto';
import { claimClaudeQuota, claudeAccountKey, saveClaudeQuota, type ClaudeQuotaWindow } from './claude-quota.js';
import { buildRateLimitWindow, rateLimitWindows } from './rate-limits.js';

type UsageResponse = Pick<SDKControlGetUsageResponse, 'rate_limits_available' | 'rate_limits'>;
type UsageQuery = Partial<Pick<Query, 'accountInfo' | 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET'>>;
type ReadState =
  | { phase: 'idle'; nextOwner: number }
  | { phase: 'reading' | 'superseded'; nextOwner: number; owner: number; completion: Promise<void> }
  | { phase: 'closed'; nextOwner: number };
type HeldWindow = ClaudeQuotaWindow & { membership: 'present' | 'removed' };
type IdentityState =
  | { phase: 'unverified' | 'unavailable' | 'closed' }
  | { phase: 'checking'; completion: Promise<void> }
  | { phase: 'verified'; cacheKey: string; token: string; saved?: string };
type UsageOptions = { expectedAccount?: () => string | null | undefined; persist?: boolean };

export function claudePlanWindows(response: UsageResponse): RateLimitWindow[] {
  if (!response.rate_limits_available || response.rate_limits === null) return [];
  return Object.entries(response.rate_limits).flatMap(([kind, window]) => {
    if (kind === 'extra_usage') return [];
    if (kind === 'model_scoped') return (response.rate_limits?.model_scoped ?? []).flatMap((model) => {
      const built = buildRateLimitWindow({ kind: `model_scoped:${model.display_name}`, label: model.display_name, utilization: model.utilization, resetsAt: model.resets_at, windowDurationMins: 10080 }, 'read');
      return built === undefined ? [] : [built];
    });
    if (window === null || typeof window !== 'object' || !('utilization' in window)) return [];
    const built = buildRateLimitWindow({ kind, utilization: window.utilization, resetsAt: 'resets_at' in window ? window.resets_at : undefined }, 'read');
    return built === undefined ? [] : [built];
  });
}

export class ClaudePlanUsage {
  private state: ReadState = { phase: 'idle', nextOwner: 1 };
  private readonly windows = new Map<string, HeldWindow>();
  private identity: IdentityState = { phase: 'unverified' };
  private readonly query: UsageQuery;
  private readonly publish: (update: RateLimitSnapshot & { account: string }) => void;
  private readonly onAccount: (account: string | null) => void;
  private readonly options: UsageOptions;

  constructor(
    query: UsageQuery,
    publish: (update: RateLimitSnapshot & { account: string }) => void,
    onAccount: (account: string | null) => void,
    options: UsageOptions = {},
  ) {
    this.query = query;
    this.publish = publish;
    this.onAccount = onAccount;
    this.options = options;
  }

  verifyAccount(): Promise<void> {
    if (this.identity.phase === 'checking') return this.identity.completion;
    if (this.identity.phase !== 'unverified') return Promise.resolve();
    const completion = Promise.resolve().then(() => this.identify());
    this.identity = { phase: 'checking', completion };
    return completion;
  }

  private async identify(): Promise<void> {
    if (!this.isCheckingIdentity()) return;
    let account: string | undefined;
    try {
      if (this.options.expectedAccount?.() !== null) {
        const info = await this.query.accountInfo?.();
        if (info?.apiProvider === undefined || info.apiProvider === 'firstParty') account = claudeAccountKey(info?.email);
      }
    } catch { /* Identity is optional; the SDK reply and error stay private. */ }
    if (!this.isCheckingIdentity()) return;
    const expected = this.options.expectedAccount?.();
    if (account === undefined || (expected !== undefined && expected !== account)) {
      this.identity = { phase: 'unavailable' };
      this.onAccount(null);
      return;
    }
    const saved = this.options.persist === false ? [] : claimClaudeQuota(account);
    const token = randomUUID();
    this.identity = { phase: 'verified', cacheKey: account, token, ...(saved.length === 0 ? {} : { saved: JSON.stringify(saved) }) };
    for (const row of saved) this.windows.set(row.window.kind, { ...row, membership: 'present' });
    this.onAccount(token);
    if (saved.length > 0 && !this.isClosed()) {
      this.publish({ account: token, windows: saved.map((row) => row.window), availability: 'available' });
    }
  }

  private isCheckingIdentity(): boolean {
    return this.identity.phase === 'checking';
  }

  private isClosed(): boolean {
    return this.state.phase === 'closed';
  }

  invalidateUnless(expected: string | null | undefined, revokePending: boolean): boolean {
    if (this.identity.phase === 'closed') return false;
    if (expected !== null && (this.identity.phase === 'verified' ? this.identity.cacheKey === expected : !revokePending)) return false;
    this.close();
    return true;
  }

  refresh(): Promise<void> {
    if (this.state.phase === 'closed') return Promise.resolve();
    if (this.state.phase !== 'idle') return this.state.completion;
    const owner = this.state.nextOwner;
    const completion = Promise.resolve().then(async () => {
      if (this.identity.phase !== 'verified') await this.verifyAccount();
      if (this.isClosed()) return;
      const read = this.query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
      if (this.identity.phase !== 'verified' || typeof read !== 'function') {
        this.settle(owner, undefined, 'unsupported');
        return;
      }
      try {
        this.settle(owner, await read.call(this.query, { skipBehaviors: true }));
      } catch {
        this.settle(owner);
      }
    });
    this.state = { phase: 'reading', owner, nextOwner: owner + 1, completion };
    return completion;
  }

  acceptEvent(info: Record<string, unknown>): void {
    if (this.state.phase === 'closed' || this.identity.phase !== 'verified') return;
    const windows = rateLimitWindows(info);
    if (windows.length === 0) return;
    if (this.state.phase === 'reading') this.state = { ...this.state, phase: 'superseded' };
    this.merge(windows, 'event');
    this.emit('available');
  }

  close(): void {
    if (this.state.phase === 'closed') return;
    this.state = { phase: 'closed', nextOwner: this.state.nextOwner };
    this.identity = { phase: 'closed' };
    this.windows.clear();
    this.onAccount(null);
  }

  private settle(owner: number, response?: UsageResponse, failure: RateLimitAvailability = 'read_failed'): void {
    if (this.state.phase === 'closed' || this.state.phase === 'idle' || this.state.owner !== owner) return;
    const phase = this.state.phase;
    this.state = { phase: 'idle', nextOwner: this.state.nextOwner };
    if (phase === 'superseded') return;
    if (response === undefined) this.emit(failure);
    else if (!response.rate_limits_available || response.rate_limits === null) this.emit('account_unavailable');
    else {
      const models = response.rate_limits.model_scoped;
      if (models !== undefined) {
        const kinds = new Set(models.map((model) => `model_scoped:${model.display_name}`));
        for (const [kind, held] of this.windows) if (kind.startsWith('model_scoped:') && !kinds.has(kind)) this.windows.set(kind, { ...held, membership: 'removed' });
      }
      this.merge(claudePlanWindows(response), 'read');
      this.emit('available');
    }
  }

  private merge(windows: RateLimitWindow[], source: HeldWindow['percentageSource']): void {
    for (const window of windows) {
      const held = this.windows.get(window.kind);
      const advanced = held?.window.resetsAt !== undefined && window.resetsAt !== undefined && window.resetsAt > held.window.resetsAt;
      const { usedPercent: priorPercent, status: priorStatus, ...metadata } = held?.window ?? {};
      const { usedPercent: incomingPercent, ...fields } = window;
      const percentageSource = held?.percentageSource === 'read' ? 'read' : source;
      const usedPercent = source === 'read' ? incomingPercent : held?.percentageSource === 'read' ? priorPercent : incomingPercent ?? (advanced ? undefined : priorPercent);
      this.windows.set(window.kind, {
        percentageSource,
        membership: 'present',
        window: {
          ...metadata,
          ...(!advanced && priorStatus !== undefined ? { status: priorStatus } : {}),
          ...fields,
          ...(usedPercent === undefined ? {} : { usedPercent }),
        },
      });
    }
  }

  private emit(availability: RateLimitAvailability): void {
    const identity = this.identity;
    if (identity.phase !== 'verified') return;
    const rows = [...this.windows.values()].filter((held) => held.membership === 'present').map(({ window, percentageSource }) => ({ window, percentageSource }));
    if (availability === 'available' && this.options.persist !== false) {
      const saved = JSON.stringify(rows);
      if (identity.saved !== saved && saveClaudeQuota(identity.cacheKey, rows)) identity.saved = saved;
    }
    this.publish({ account: identity.token, windows: rows.map((row) => row.window), availability });
  }
}
