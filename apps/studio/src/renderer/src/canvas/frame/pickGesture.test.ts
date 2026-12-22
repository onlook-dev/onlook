import { describe, expect, it } from 'bun:test';

import { clickSendsPick, pickPressAfter, PICK_PRESS_TRAVEL, type PickPress, type PickPressEvent } from './pickGesture.js';

const COLUMNS = ['inert', 'idle', 'pressed', 'suppressed'] as const satisfies readonly PickPress[];

const STILL = { kind: 'pointermove', gestureInFlight: false, travel: 0 } as const satisfies PickPressEvent;
const DRAGGED = { kind: 'pointermove', gestureInFlight: false, travel: PICK_PRESS_TRAVEL + 1 } as const satisfies PickPressEvent;

/** One row per event case, one cell per phase in `COLUMNS` order. */
const TABLE: readonly (readonly [string, PickPressEvent, readonly PickPress[]])[] = [
  ['this Frame may pick', { kind: 'gate', canPick: true }, ['idle', 'idle', 'pressed', 'suppressed']],
  ['the gate goes away', { kind: 'gate', canPick: false }, ['inert', 'inert', 'inert', 'inert']],
  ['a primary press', { kind: 'pointerdown', isPrimary: true }, ['inert', 'pressed', 'pressed', 'pressed']],
  ['a press of another button', { kind: 'pointerdown', isPrimary: false }, ['inert', 'idle', 'pressed', 'suppressed']],
  ['a move over a canvas gesture', { kind: 'pointermove', gestureInFlight: true, travel: 0 }, ['inert', 'idle', 'suppressed', 'suppressed']],
  ['a move that stayed put', STILL, ['inert', 'idle', 'pressed', 'suppressed']],
  ['a move that dragged', DRAGGED, ['inert', 'idle', 'suppressed', 'suppressed']],
  ['a release', { kind: 'click' }, ['inert', 'idle', 'idle', 'idle']],
  ['a cancelled pointer', { kind: 'pointercancel' }, ['inert', 'idle', 'idle', 'idle']],
  ['a pointer that left', { kind: 'pointerleave' }, ['inert', 'idle', 'suppressed', 'suppressed']],
];

describe('the shield press table', () => {
  it('names every event against every phase', () => {
    expect(new Set(TABLE.map(([, event]) => event.kind))).toEqual(new Set([
      'gate', 'pointerdown', 'pointermove', 'click', 'pointercancel', 'pointerleave',
    ]));
    expect(TABLE.map(([, , row]) => row.length)).toEqual(TABLE.map(() => COLUMNS.length));
  });

  for (const [name, event, row] of TABLE) {
    for (const [index, next] of row.entries()) {
      const from = COLUMNS[index]!;
      it(`${name}, ${from}: ${next}`, () => {
        expect(pickPressAfter(from, event)).toBe(next);
      });
    }
  }
});

it('sends the pick on a release the canvas is not already gesturing through', () => {
  expect(clickSendsPick('pressed', false)).toBe(true);
  expect(clickSendsPick('pressed', true)).toBe(false);
  expect(clickSendsPick('idle', false)).toBe(true);
  expect(clickSendsPick('idle', true)).toBe(false);
  expect(clickSendsPick('suppressed', false)).toBe(false);
  expect(clickSendsPick('suppressed', true)).toBe(false);
  expect(clickSendsPick('inert', false)).toBe(false);
  expect(clickSendsPick('inert', true)).toBe(false);
});

const after = (press: PickPress, ...events: PickPressEvent[]): PickPress =>
  events.reduce(pickPressAfter, press);

it('sends the pick on a press released where no gesture is in flight', () => {
  const pressed = after('inert', { kind: 'gate', canPick: true }, { kind: 'pointerdown', isPrimary: true });
  expect(pressed).toBe('pressed');
  expect(clickSendsPick(pressed, false)).toBe(true);
  expect(pickPressAfter(pressed, { kind: 'click' })).toBe('idle');
});

it('leaves a release the canvas is gesturing through to that gesture', () => {
  const pressed = after('inert', { kind: 'gate', canPick: true }, { kind: 'pointerdown', isPrimary: true });
  expect(clickSendsPick(pressed, true)).toBe(false);
  expect(pickPressAfter(pressed, { kind: 'click' })).toBe('idle');
});

// A click with no press of its own is the shape every synthetic click takes, and the shield has no keyboard path (ONL-3698).
it('treats a click with no press recorded as a pick', () => {
  expect(clickSendsPick(after('inert', { kind: 'gate', canPick: true }), false)).toBe(true);
});

// The gesture registers at React Flow's drag start, after the press, and is gone again by the release (ONL-3698).
it('leaves the release of a press that moved over a canvas gesture to that gesture', () => {
  const moved = after('inert',
    { kind: 'gate', canPick: true },
    { kind: 'pointerdown', isPrimary: true },
    { kind: 'pointermove', gestureInFlight: true, travel: 0 },
  );
  expect(moved).toBe('suppressed');
  expect(clickSendsPick(moved, false)).toBe(false);
});

it('keeps a press that stayed put over nothing on the pick', () => {
  const moved = after('inert', { kind: 'gate', canPick: true }, { kind: 'pointerdown', isPrimary: true }, STILL);
  expect(moved).toBe('pressed');
  expect(clickSendsPick(moved, false)).toBe(true);
});

// A plain Frame drag is nobody's gesture in flight, so travel is the only thing that tells it from a click (ONL-3698).
it('leaves the release of a press that dragged over no gesture to the canvas', () => {
  const dragged = after('inert', { kind: 'gate', canPick: true }, { kind: 'pointerdown', isPrimary: true }, DRAGGED);
  expect(dragged).toBe('suppressed');
  expect(clickSendsPick(dragged, false)).toBe(false);
});

it('keeps a press that travelled no further than the canvas lets a click travel', () => {
  const nudged = after('inert',
    { kind: 'gate', canPick: true },
    { kind: 'pointerdown', isPrimary: true },
    { kind: 'pointermove', gestureInFlight: false, travel: PICK_PRESS_TRAVEL },
  );
  expect(nudged).toBe('pressed');
  expect(clickSendsPick(nudged, false)).toBe(true);
});

it('suppresses only a move made during a press', () => {
  const idle = after('inert', { kind: 'gate', canPick: true }, DRAGGED);
  expect(idle).toBe('idle');
  expect(clickSendsPick(idle, false)).toBe(true);
});

it.each([
  ['a release', { kind: 'click' }, 'idle'],
  ['a cancelled pointer', { kind: 'pointercancel' }, 'idle'],
  ['a fresh press', { kind: 'pointerdown', isPrimary: true }, 'pressed'],
  ['the gate going away', { kind: 'gate', canPick: false }, 'inert'],
] as const satisfies readonly (readonly [string, PickPressEvent, PickPress])[])(
  'lets %s end a suppressed press',
  (_name, event, next) => {
    const moved = after('inert',
      { kind: 'gate', canPick: true },
      { kind: 'pointerdown', isPrimary: true },
      { kind: 'pointermove', gestureInFlight: true, travel: 0 },
    );
    expect(pickPressAfter(moved, event)).toBe(next);
  },
);

it('gives a cancelled press back to the next pick', () => {
  const cancelled = after('inert',
    { kind: 'gate', canPick: true },
    { kind: 'pointerdown', isPrimary: true },
    { kind: 'pointercancel' },
  );
  expect(cancelled).toBe('idle');
  expect(clickSendsPick(cancelled, false)).toBe(true);
});

// The mark outlives the leave, so a pointer that wandered off the shield and back cannot release as a pick (ONL-3698).
it('refuses the release of a press the pointer left without releasing, and gives the next press its pick', () => {
  const left = after('inert',
    { kind: 'gate', canPick: true },
    { kind: 'pointerdown', isPrimary: true },
    { kind: 'pointerleave' },
  );
  expect(left).toBe('suppressed');
  expect(clickSendsPick(left, false)).toBe(false);
  const pressedAgain = pickPressAfter(left, { kind: 'pointerdown', isPrimary: true });
  expect(pressedAgain).toBe('pressed');
  expect(clickSendsPick(pressedAgain, false)).toBe(true);
});

it('sends no pick for a press the gate abandoned, and takes the press no further', () => {
  const abandoned = after('inert',
    { kind: 'gate', canPick: true },
    { kind: 'pointerdown', isPrimary: true },
    { kind: 'gate', canPick: false },
  );
  expect(abandoned).toBe('inert');
  expect(clickSendsPick(abandoned, false)).toBe(false);
  expect(pickPressAfter(abandoned, { kind: 'click' })).toBe('inert');
  expect(after(abandoned, { kind: 'click' }, { kind: 'gate', canPick: true })).toBe('idle');
});

it('keeps the press of the primary button when another button goes down over it', () => {
  const pressed = after('inert',
    { kind: 'gate', canPick: true },
    { kind: 'pointerdown', isPrimary: true },
    { kind: 'pointerdown', isPrimary: false },
  );
  expect(pressed).toBe('pressed');
  expect(after('inert', { kind: 'gate', canPick: true }, { kind: 'pointerdown', isPrimary: false })).toBe('idle');
});
