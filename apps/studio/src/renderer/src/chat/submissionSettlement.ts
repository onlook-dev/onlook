/** A later edit wins, even when it happens to recreate the submitted value. */
export function shouldClearComposerText(
  submittedRevision: number,
  currentRevision: number,
): boolean {
  return submittedRevision === currentRevision;
}

/** What an accepted send does with the canvas picks it carried: its element picks and its selected objects together. */
export type PickSettlement = 'release' | 'hold';

/**
 * A held prompt keeps the picks it was about: a take restores only its images, so the live
 * selection is the only thing that can rebuild its element and frame context (ONL-2294). The next
 * delivered send carries those picks too, and releases them with its own (ONL-3617).
 */
export function pickSettlement(held: boolean): PickSettlement {
  return held ? 'hold' : 'release';
}
