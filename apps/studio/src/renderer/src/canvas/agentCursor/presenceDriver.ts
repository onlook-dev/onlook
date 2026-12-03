import type { CanvasDoc, CanvasPageId, OutsideAgentPresence } from '@studio/events';
import type { CursorEngine } from './engine.js';
import { followPageOf } from './geometry.js';

export interface PresenceDriverDeps {
  engine: Pick<CursorEngine, 'apply' | 'enterFresh' | 'refollow'>;
  canvas: () => { doc: CanvasDoc | null; pageId: CanvasPageId | undefined };
  /** Takes a following person to a page; the page change then reaches `pageChanged`. */
  turnPage: (pageId: CanvasPageId) => void;
  presence: () => OutsideAgentPresence | null;
  /** Runs once the new page's camera has been restored. */
  afterLayout: (run: () => void) => void;
}

export interface PresenceDriver {
  presenceChanged: (now: { presence: OutsideAgentPresence | null; following: boolean }, before: { presence: OutsideAgentPresence | null; following: boolean }) => void;
  /** The canvas changed page, by the person or by following: the cursor re-enters on the page now shown, or leaves it. */
  pageChanged: () => void;
}

/** A page change is asked for only by something new: a move, a fit, or following just turning on. A new line alone never moves the person. */
function asksForPage(now: OutsideAgentPresence | null, before: OutsideAgentPresence | null, startedFollowing: boolean): boolean {
  if (now === null) return false;
  return startedFollowing || before === null || now.move !== before.move || now.fit !== before.fit || now.parked !== before.parked;
}

export function createPresenceDriver(deps: PresenceDriverDeps): PresenceDriver {
  let turn = 0;
  const reenter = (): void => {
    deps.engine.enterFresh();
    turn += 1;
    const mine = turn;
    deps.afterLayout(() => {
      if (mine === turn) deps.engine.apply(deps.presence());
    });
  };
  return {
    presenceChanged(now, before) {
      const startedFollowing = now.following && !before.following;
      if (asksForPage(now.presence, before.presence, startedFollowing)) {
        const { doc, pageId } = deps.canvas();
        const page = followPageOf(doc, pageId, now.presence, now.following);
        if (page !== null) {
          deps.turnPage(page);
          if (deps.canvas().pageId !== pageId) return;
        }
      }
      if (now.presence !== before.presence) deps.engine.apply(now.presence);
      if (startedFollowing) deps.engine.refollow();
    },
    pageChanged: reenter,
  };
}
