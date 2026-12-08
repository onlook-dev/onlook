import type { RateLimitWindow, StudioEvent } from '@studio/events';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { eraseStateFile, readStateFile, writeStateFile } from '../state/file.js';
import { stateRoot } from '../state/root.js';
import { obj } from './coerce.js';
import { buildRateLimitWindow } from './rate-limits.js';

export type ClaudeQuotaWindow = { window: RateLimitWindow; percentageSource: 'read' | 'event' };
const VERSION = 1;

export function claudeAccountKey(email: unknown): string | undefined {
  const normalized = typeof email === 'string' ? email.trim().toLowerCase() : '';
  return normalized ? createHash('sha256').update(`claude-quota\0${normalized}`).digest('hex') : undefined;
}

export function isClaudeQuotaEvent(event: StudioEvent): boolean {
  return event.type === 'usage.account' || event.type === 'usage.limits';
}

function quotaPath(): string {
  return join(stateRoot(), 'claude-quota.json');
}

export function clearClaudeQuotaUnless(account: string | null): void {
  try {
    const path = quotaPath();
    if (account === null || quotaRecord(path)?.['account'] !== account) eraseStateFile(path, VERSION);
  } catch {
    // Quota storage is optional to chat.
  }
}

function quotaRecord(path: string): Record<string, unknown> | undefined {
  const file = readStateFile(path, VERSION);
  return file.kind === 'data' && file.version === VERSION ? obj(file.data) : undefined;
}

export function claimClaudeQuota(account: string): ClaudeQuotaWindow[] {
  try {
    const path = quotaPath();
    const record = quotaRecord(path);
    if (record?.['account'] !== account) {
      writeStateFile(path, VERSION, { account, windows: [] }, { durable: true });
      return [];
    }
    const windows = record['windows'];
    if (!Array.isArray(windows)) return [];
    const now = Date.now() / 1000;
    return windows.flatMap((entry: unknown) => {
      const saved = obj(entry);
      const row = obj(saved?.['window']);
      const source = saved?.['percentageSource'];
      if (!row || (source !== 'read' && source !== 'event')) return [];
      const window = buildRateLimitWindow({ kind: row['kind'], utilization: row['usedPercent'], resetsAt: row['resetsAt'], status: row['status'], label: row['label'], windowDurationMins: row['windowDurationMins'] }, source);
      return window?.resetsAt !== undefined && window.resetsAt > now ? [{ window, percentageSource: source }] : [];
    });
  } catch {
    return [];
  }
}

export function saveClaudeQuota(account: string, rows: ClaudeQuotaWindow[]): boolean {
  try {
    const path = quotaPath();
    return quotaRecord(path)?.['account'] === account && writeStateFile(path, VERSION, { account, windows: rows }, { durable: true });
  } catch {
    return false;
  }
}
