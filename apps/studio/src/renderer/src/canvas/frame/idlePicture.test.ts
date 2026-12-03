import { describe, expect, it } from 'bun:test';

import { idlePictureAfter, idlePictureValue, idlePictureWaitLeft, NO_IDLE_PICTURE, PAINT_WAIT_MS, type IdlePicture, type IdlePictureEvent } from './idlePicture.js';

const KEY = 'guest-1';
const VALUE = 'data:image/png;base64,page';
const SINCE = 1_000;
const NOW = SINCE + 250;

const PHASES = {
  none: NO_IDLE_PICTURE,
  held: { phase: 'held', key: KEY, value: VALUE },
  waking: { phase: 'waking', key: KEY, value: VALUE, since: SINCE },
  'waiting-paint': { phase: 'waiting-paint', key: KEY, value: VALUE, since: SINCE },
} satisfies Record<IdlePicture['phase'], IdlePicture>;

type Name = keyof typeof PHASES;
const COLUMNS = ['none', 'held', 'waking', 'waiting-paint'] as const satisfies readonly Name[];

/** What a cell says: the phase the event moves to, or that the value passed in comes back. */
type Outcome = Name | 'unchanged';

/** One row per event case, one cell per phase in `COLUMNS` order. */
const TABLE: readonly (readonly [string, IdlePictureEvent, readonly Outcome[]])[] = [
  ['another picture', { kind: 'captured', key: KEY, value: 'data:image/png;base64,newer' }, ['held', 'held', 'held', 'held']],
  ['the same picture again', { kind: 'captured', key: KEY, value: VALUE }, ['held', 'unchanged', 'held', 'held']],
  ['a load starting', { kind: 'load', phase: 'starting', now: NOW }, ['unchanged', 'waking', 'unchanged', 'waking']],
  ['a load loading', { kind: 'load', phase: 'loading', now: NOW }, ['unchanged', 'waking', 'unchanged', 'waking']],
  ['a load ready', { kind: 'load', phase: 'ready', now: NOW }, ['unchanged', 'waiting-paint', 'waiting-paint', 'unchanged']],
  ['a load that failed', { kind: 'load', phase: 'failed', now: NOW }, ['unchanged', 'waiting-paint', 'waiting-paint', 'unchanged']],
  ['a page that is gone', { kind: 'load', phase: 'gone', now: NOW }, ['unchanged', 'waiting-paint', 'waiting-paint', 'unchanged']],
  ['a load past the wait', { kind: 'load', phase: 'loading', now: SINCE + PAINT_WAIT_MS }, ['unchanged', 'waking', 'none', 'none']],
  ['a page that painted', { kind: 'painted' }, ['unchanged', 'unchanged', 'unchanged', 'none']],
  ['no paint inside the wait', { kind: 'paint-missing', now: NOW }, ['unchanged', 'unchanged', 'unchanged', 'unchanged']],
  ['no paint past the wait', { kind: 'paint-missing', now: SINCE + PAINT_WAIT_MS }, ['unchanged', 'unchanged', 'none', 'none']],
  ['a picture that would not decode', { kind: 'decode-failed' }, ['unchanged', 'none', 'none', 'none']],
  ['a pause with no picture', { kind: 'dropped' }, ['unchanged', 'none', 'none', 'none']],
];

describe('the Frame picture table', () => {
  it('names every event case against every phase', () => {
    expect(new Set(TABLE.map(([, event]) => event.kind))).toEqual(new Set([
      'captured', 'load', 'painted', 'paint-missing', 'decode-failed', 'dropped',
    ]));
    expect(TABLE.map(([, , row]) => row.length)).toEqual(TABLE.map(() => COLUMNS.length));
  });

  for (const [name, event, row] of TABLE) {
    for (const [index, outcome] of row.entries()) {
      const from = COLUMNS[index]!;
      it(`${name}, ${from}: ${outcome}`, () => {
        const picture: IdlePicture = PHASES[from];
        const next = idlePictureAfter(picture, event);
        if (outcome === 'unchanged') {
          expect(next).toBe(picture);
          return;
        }
        expect(next.phase).toBe(outcome);
        if (next.phase !== 'none') expect(next.key).toBe(KEY);
      });
    }
  }
});

// A paused Frame waits for nothing: its picture is the cover, and only a wake puts it on the clock (ONL-3414).
it('puts a paused picture on the clock only once its Frame wakes', () => {
  expect(idlePictureWaitLeft(PHASES.held, SINCE + PAINT_WAIT_MS)).toBeUndefined();
  expect(idlePictureAfter(PHASES.held, { kind: 'paint-missing', now: SINCE + PAINT_WAIT_MS })).toBe(PHASES.held);
  const woken = idlePictureAfter(PHASES.held, { kind: 'load', phase: 'loading', now: SINCE });
  expect(woken).toEqual({ phase: 'waking', key: KEY, value: VALUE, since: SINCE });
  expect(idlePictureWaitLeft(woken, SINCE + 5_000)).toBe(PAINT_WAIT_MS - 5_000);
});

it('gives a picture up when the wait runs out on a load that never settles', () => {
  const waking = PHASES.waking;
  expect(idlePictureAfter(waking, { kind: 'load', phase: 'loading', now: SINCE + PAINT_WAIT_MS - 1 })).toBe(waking);
  expect(idlePictureAfter(waking, { kind: 'load', phase: 'loading', now: SINCE + PAINT_WAIT_MS })).toEqual(NO_IDLE_PICTURE);
  expect(idlePictureWaitLeft(waking, SINCE + PAINT_WAIT_MS + 5_000)).toBe(0);
});

it('gives the picture up once the wait runs out waiting on paint, and keeps it until then', () => {
  const waiting = PHASES['waiting-paint'];
  expect(idlePictureAfter(waiting, { kind: 'paint-missing', now: SINCE + PAINT_WAIT_MS - 1 })).toBe(waiting);
  expect(idlePictureAfter(waiting, { kind: 'paint-missing', now: SINCE + PAINT_WAIT_MS })).toEqual(NO_IDLE_PICTURE);
});

// One clock covers the wake, so a page that starts another load inside every window still reaches the ceiling.
it('does not start the wait over when the Frame loads another page', () => {
  const waiting = idlePictureAfter(PHASES.held, { kind: 'load', phase: 'ready', now: SINCE });
  const again = idlePictureAfter(waiting, { kind: 'load', phase: 'loading', now: SINCE + PAINT_WAIT_MS - 2 });
  expect(again).toEqual({ phase: 'waking', key: KEY, value: VALUE, since: SINCE });
  expect(idlePictureAfter(again, { kind: 'load', phase: 'ready', now: SINCE + PAINT_WAIT_MS - 1 })).toEqual({ phase: 'waiting-paint', key: KEY, value: VALUE, since: SINCE });
  expect(idlePictureAfter(again, { kind: 'load', phase: 'ready', now: SINCE + PAINT_WAIT_MS })).toEqual(NO_IDLE_PICTURE);
});

it('shows a picture only to the guest it was taken from', () => {
  expect(idlePictureValue(PHASES.held, KEY)).toBe(VALUE);
  expect(idlePictureValue(PHASES.waking, KEY)).toBe(VALUE);
  expect(idlePictureValue(PHASES['waiting-paint'], KEY)).toBe(VALUE);
  expect(idlePictureValue(PHASES.held, 'guest-2')).toBeNull();
  expect(idlePictureValue(NO_IDLE_PICTURE, KEY)).toBeNull();
});
