import type { ComposerDraft } from '@studio/events';
import { shallow } from 'zustand/vanilla/shallow';

export const DRAFT_SAVE_DELAY = 250;

type SavePhase = { kind: 'idle' } | { kind: 'pending'; revision: number; draft: ComposerDraft; timer: ReturnType<typeof setTimeout> } | { kind: 'disposed' };

function sameDraft(left: ComposerDraft, right: ComposerDraft): boolean {
  return left.text === right.text &&
    sameItems(left.images, right.images) &&
    sameItems(left.skills, right.skills) &&
    sameItems(left.artifacts, right.artifacts);
}

function sameItems(left: readonly object[] = [], right: readonly object[] = []): boolean {
  return left.length === right.length && left.every((item, index) => shallow(item, right[index]));
}

export function createDraftSave(write: (draft: ComposerDraft) => void) {
  let phase: SavePhase = { kind: 'idle' };
  let latest: ComposerDraft | undefined;
  let revision = 0;
  const flush = (): void => {
    if (phase.kind !== 'pending') return;
    const pending = phase;
    clearTimeout(pending.timer);
    phase = { kind: 'idle' };
    write(pending.draft);
  };
  return {
    flush,
    update(draft: ComposerDraft | undefined): void {
      if (phase.kind === 'disposed' || draft === undefined || (latest !== undefined && sameDraft(latest, draft))) return;
      latest = draft;
      if (phase.kind === 'pending') clearTimeout(phase.timer);
      const ownedRevision = ++revision;
      const timer = setTimeout(() => {
        if (phase.kind === 'pending' && phase.revision === ownedRevision) flush();
      }, DRAFT_SAVE_DELAY);
      phase = { kind: 'pending', revision: ownedRevision, draft, timer };
    },
    dispose(): void {
      flush();
      phase = { kind: 'disposed' };
    },
  };
}
