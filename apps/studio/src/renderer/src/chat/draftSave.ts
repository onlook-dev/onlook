import type { ComposerDraft } from '@studio/events';
import { shallow } from 'zustand/vanilla/shallow';

type SavePhase = 'active' | 'failed' | 'disposed';

export function sameDraft(left: ComposerDraft, right: ComposerDraft): boolean {
  return left.text === right.text &&
    sameItems(left.images, right.images) &&
    sameItems(left.skills, right.skills) &&
    sameItems(left.artifacts, right.artifacts);
}

function sameItems(left: readonly object[] = [], right: readonly object[] = []): boolean {
  return left.length === right.length && left.every((item, index) => shallow(item, right[index]));
}

export function createDraftSave(write: (draft: ComposerDraft) => void) {
  let phase: SavePhase = 'active';
  let latest: ComposerDraft | undefined;
  return {
    update(draft: ComposerDraft | undefined): void {
      if (phase === 'disposed' || draft === undefined || (phase === 'active' && latest !== undefined && sameDraft(latest, draft))) return;
      try {
        write(draft);
        latest = draft;
        phase = 'active';
      } catch (error) {
        phase = 'failed';
        throw error;
      }
    },
    dispose(): void {
      phase = 'disposed';
    },
  };
}
