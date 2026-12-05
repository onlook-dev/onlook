import { MAX_PROJECT_TABS, type TabRecord, type WindowRecord } from '@studio/events';

export interface RestorePlan {
  /** Minted cold, in this order: nothing starts until a first activation (ONL-2208). */
  tabs: TabRecord[];
  /** Absent means home stays forward — the active state may name no member. */
  activate?: string;
}

export interface RestoreProbe {
  /** A missing worktree drops from the set; the stored value is NOT rewritten, because a missing path can be transient. */
  exists: (workspacePath: string) => boolean;
  isOpen: (workspacePath: string) => boolean;
  openProjectCount: number;
}

export function planRestore(record: WindowRecord | undefined, probe: RestoreProbe): RestorePlan {
  if (record === undefined) return { tabs: [] };
  const seen = new Set<string>();
  const candidates = record.tabs.filter((entry) => {
    if (seen.has(entry.workspacePath)) return false;
    if (probe.isOpen(entry.workspacePath) || !probe.exists(entry.workspacePath)) return false;
    seen.add(entry.workspacePath);
    return true;
  });
  const capacity = Math.max(0, MAX_PROJECT_TABS - probe.openProjectCount);
  const tabs = candidates.slice(0, capacity);
  if (record.active.kind === 'home') return { tabs };
  const active = record.active.workspacePath;
  const activeEntry = candidates.find((entry) => entry.workspacePath === active);
  if (capacity > 0 && activeEntry !== undefined && !tabs.includes(activeEntry)) {
    tabs.splice(capacity - 1, 1, activeEntry);
  }
  const isRestored = tabs.some((entry) => entry.workspacePath === active);
  return isRestored || probe.isOpen(active) ? { tabs, activate: active } : { tabs };
}
