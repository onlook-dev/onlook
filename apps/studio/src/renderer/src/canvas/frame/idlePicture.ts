import { frameLoadIsPending, type FrameLoadPhase } from './frameLoad.js';

/** The picture covers the live page, so a wake that never arrives gives it up rather than keep it for ever (ONL-3414). */
export const PAINT_WAIT_MS = 20_000;

export type IdlePictureKey = number | string;

/**
 * The still a Frame shows while its page is away: `held` belongs to a paused Frame and waits for nothing,
 * and a wake runs `waking` then `waiting-paint` on one clock started at `since` (ONL-3414).
 */
export type IdlePicture =
  | { readonly phase: 'none' }
  | { readonly phase: 'held'; readonly key: IdlePictureKey; readonly value: string }
  | { readonly phase: 'waking' | 'waiting-paint'; readonly key: IdlePictureKey; readonly value: string; readonly since: number };

export type IdlePictureEvent =
  | { kind: 'captured'; key: IdlePictureKey; value: string }
  | { kind: 'load'; phase: FrameLoadPhase; now: number }
  | { kind: 'painted' }
  | { kind: 'paint-missing'; now: number }
  | { kind: 'decode-failed' }
  | { kind: 'dropped' };

export const NO_IDLE_PICTURE: IdlePicture = { phase: 'none' };

function waitRanOut(picture: IdlePicture, now: number): boolean {
  return (picture.phase === 'waking' || picture.phase === 'waiting-paint') && now - picture.since >= PAINT_WAIT_MS;
}

export function idlePictureAfter(picture: IdlePicture, event: IdlePictureEvent): IdlePicture {
  switch (event.kind) {
    case 'captured':
      return picture.phase === 'held' && picture.key === event.key && picture.value === event.value
        ? picture
        : { phase: 'held', key: event.key, value: event.value };
    case 'load': {
      if (picture.phase === 'none') return picture;
      // A load that starts over keeps the wake's clock, so only a Frame that pauses again takes its picture off it.
      const since = picture.phase === 'held' ? event.now : picture.since;
      if (event.now - since >= PAINT_WAIT_MS) return NO_IDLE_PICTURE;
      // A load on its way is what the picture waits for; its paint would be the page the picture replaces.
      const phase = frameLoadIsPending(event.phase) ? 'waking' as const : 'waiting-paint' as const;
      return picture.phase === phase ? picture : { phase, key: picture.key, value: picture.value, since };
    }
    case 'painted':
      return picture.phase === 'waiting-paint' ? NO_IDLE_PICTURE : picture;
    case 'paint-missing':
      return waitRanOut(picture, event.now) ? NO_IDLE_PICTURE : picture;
    case 'decode-failed':
    case 'dropped':
      return picture.phase === 'none' ? picture : NO_IDLE_PICTURE;
    default: {
      const unreached: never = event;
      throw new Error(`unhandled idle picture event ${(unreached as { kind: string }).kind}`);
    }
  }
}

/** How long a waking picture may still cover its Frame, so the wait itself is what schedules the next look. */
export function idlePictureWaitLeft(picture: IdlePicture, now: number): number | undefined {
  return picture.phase === 'waking' || picture.phase === 'waiting-paint'
    ? Math.max(PAINT_WAIT_MS - (now - picture.since), 0)
    : undefined;
}

/** A picture belongs to the guest it was taken from, so a Frame that remounted elsewhere shows none (ONL-2987). */
export function idlePictureValue(picture: IdlePicture, key: IdlePictureKey): string | null {
  return picture.phase === 'none' || picture.key !== key ? null : picture.value;
}
