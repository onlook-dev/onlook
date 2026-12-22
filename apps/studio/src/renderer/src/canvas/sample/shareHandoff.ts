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

export function takeShareHandoff(target: ShareHandoffTarget, now = Date.now()): ShareSnapshot | undefined {
  const seed = held;
  if (seed === undefined) return undefined;
  const live = now < seed.until;
  if (live && (seed.target.docId !== target.docId || seed.target.nodeId !== target.nodeId)) return undefined;
  held = undefined;
  return live ? seed.snapshot : undefined;
}

export function forgetShareHandoff(): void {
  held = undefined;
}

/** The panel's first snapshot: the reason the gesture that opened it already has, else what it confirmed before (ONL-3776). */
export function shareHandoffMemory(memory: ShareMemory): ShareMemory {
  return { ...memory, peek: (key) => takeShareHandoff(key) ?? memory.peek(key) };
}

/** The snapshot a Copy link answer hands the panel, or `undefined` when the panel resolves its own. */
export function shareRemedySnapshot(answer: ShareCopyAnswer): ShareSnapshot | undefined {
  switch (answer.outcome) {
    case 'needs-review': return answer.findings.length === 0 ? undefined : { phase: 'needs-review', findings: answer.findings };
    case 'disabled': return { phase: 'disabled', reason: 'disabled-by-onlook' };
    case 'failed': return { phase: 'failed', issue: answer.issue };
    case 'copied': case 'refused': case 'signed-out': return undefined;
  }
}

/** Reselects the node the gesture acted on and opens its Share panel, seeded with the reason already in hand. */
export function openShareRemedy(answer: ShareCopyAnswer, target: ShareHandoffTarget): void {
  if (answer.outcome === 'copied' || answer.outcome === 'refused') return;
  const snapshot = shareRemedySnapshot(answer);
  if (snapshot === undefined) forgetShareHandoff();
  else rememberShareHandoff(target, snapshot);
  useCanvasStore.setState({ selectedNodeIds: [target.nodeId] });
  openExportPanel();
}
