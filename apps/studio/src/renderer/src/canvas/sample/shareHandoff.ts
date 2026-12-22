import type { ShareCopyAnswer, ShareSnapshot } from '@studio/events';
import { useCanvasStore } from '../store.js';
import { openExportPanel } from './exportPanelState.js';
import type { ShareMemory } from './shareMemory.js';

/** The panel a gesture opens mounts in the same frame; a seed left behind by a closed Tab is not used (ONL-3776). */
export const SHARE_HANDOFF_FOR_MS = 10_000;

export interface ShareHandoffTarget {
  docId: string;
  nodeId: string;
}

let held: { target: ShareHandoffTarget; snapshot: ShareSnapshot; until: number } | undefined;

export function rememberShareHandoff(target: ShareHandoffTarget, snapshot: ShareSnapshot, now = Date.now()): void {
  held = { target, snapshot, until: now + SHARE_HANDOFF_FOR_MS };
}

/** Read without consuming: React calls a state initializer more than once per mount, and each must see the seed (ONL-3776). */
export function peekShareHandoff(target: ShareHandoffTarget, now = Date.now()): ShareSnapshot | undefined {
  const seed = held;
  if (seed === undefined) return undefined;
  if (now >= seed.until) {
    held = undefined;
    return undefined;
  }
  return seed.target.docId === target.docId && seed.target.nodeId === target.nodeId ? seed.snapshot : undefined;
}

export function forgetShareHandoffFor(target: ShareHandoffTarget): void {
  if (held !== undefined && held.target.docId === target.docId && held.target.nodeId === target.nodeId) held = undefined;
}

export function forgetShareHandoff(): void {
  held = undefined;
}

/** The panel's first snapshot: the reason the gesture that opened it already has, else what it confirmed before (ONL-3776). */
export function shareHandoffMemory(memory: ShareMemory): ShareMemory {
  return { ...memory, peek: (key) => peekShareHandoff(key) ?? memory.peek(key) };
}

export function shareRemedySnapshot(answer: ShareCopyAnswer): ShareSnapshot | undefined {
  switch (answer.outcome) {
    case 'needs-review': return answer.findings.length === 0 ? undefined : { phase: 'needs-review', findings: answer.findings };
    case 'disabled': return { phase: 'disabled', reason: 'disabled-by-onlook' };
    case 'failed': return { phase: 'failed', issue: answer.issue };
    case 'copied': case 'refused': case 'signed-out': return undefined;
  }
}

/** Reselects the node the gesture acted on, which the caller has not done (ONL-3776). */
export function openShareRemedy(answer: ShareCopyAnswer, target: ShareHandoffTarget): void {
  if (answer.outcome === 'copied' || answer.outcome === 'refused') return;
  const snapshot = shareRemedySnapshot(answer);
  if (snapshot === undefined) forgetShareHandoff();
  else rememberShareHandoff(target, snapshot);
  useCanvasStore.getState().selectFrame(target.nodeId, false);
  openExportPanel();
}
