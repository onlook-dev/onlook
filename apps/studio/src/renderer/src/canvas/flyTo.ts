// Pure functions only — nothing here reads a store, the clock, or `window`.

import type { CanvasNodeId } from '@studio/events';

/** What the camera does to show the object. A `center` puts it in the middle of the pane; a `pan` moves the least that brings it inside; `-to-fit` zooms out first, never in, until the whole object fits. */
export type FlyToMove = 'center' | 'pan' | 'center-to-fit' | 'pan-to-fit';

/** Who asked. The person's own press, their pick in the Designs list, or Onlook placing the view itself (ONL-3616). */
export type FlyToAsker = 'person' | 'designs' | 'onlook';

/** Sequenced: the same link pressed twice is two requests, and an effect keyed on the id alone drops the second (ONL-1995). */
export interface FlyToRequest {
  id: CanvasNodeId;
  seq: number;
  move: FlyToMove;
  by: FlyToAsker;
}

export interface FlyToPolicy {
  /** When following an outside agent ends: the person's own move ends it as the request is read, a Designs pick only once the camera has moved, and Onlook's own never (ONL-3616). */
  endsFollowing: 'at-once' | 'if-moved' | 'never';
  /** An object the canvas is not showing yet: the request waits for it to arrive, or gives up (ONL-3579). */
  whenMissing: 'wait' | 'give-up';
}

export function flyToPolicy(by: FlyToAsker): FlyToPolicy {
  if (by === 'designs') return { endsFollowing: 'if-moved', whenMissing: 'give-up' };
  // The arrival composes the object in the same update that asks, so waiting would only outlive the moment (ONL-3616).
  if (by === 'onlook') return { endsFollowing: 'never', whenMissing: 'give-up' };
  if (by === 'person') return { endsFollowing: 'at-once', whenMissing: 'wait' };
  const unreachable: never = by;
  return unreachable;
}
