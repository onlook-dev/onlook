import { describe, expect, test } from 'bun:test';
import type { OutsideAgentChange, OutsideAgentGesture } from '@studio/events';
import type { Shown } from './changes.js';
import type { Hand } from './drag.js';
import type { Box, Segment } from './motion.js';
import { BRACE_LIMIT_MS, createGestureStage, SHUTTER_WAIT_MAX_MS, type Mark } from './stage.js';

const shown = (x: number, y: number): Shown => ({ at: { x, y }, outer: { x, y: y - 30, width: 400, height: 330 } });

interface MarkLog {
  kind: 'ghost' | 'marquee';
  box: Box;
  opacity: number;
  scale: number;
  removed: boolean;
}

function rig(options: { reduced?: boolean; hand?: boolean; freeAt?: number } = {}) {
  let now = 0;
  let page = 'p1';
  const pages = new Map<string, Map<string, Shown>>([
    ['p1', new Map([['f1', shown(100, 100)], ['f2', shown(800, 100)]])],
    ['p2', new Map([['g1', shown(100, 100)], ['g2', shown(800, 100)]])],
  ]);
  const canvas = (): Map<string, Shown> => pages.get(page) ?? new Map();
  let css = '';
  const marks: MarkLog[] = [];
  const played: { path: Segment[]; after: string | null }[] = [];
  let queued: (() => void) | null = null;
  const timers: { at: number; run: () => void; live: boolean }[] = [];
  const shutters: { nodeId: string; seq: number; at: number }[] = [];
  const mark = (kind: MarkLog['kind'], box: Box): Mark => {
    const log: MarkLog = { kind, box, opacity: 1, scale: 1, removed: false };
    marks.push(log);
    return {
      place: (next) => {
        log.box = next;
      },
      opacity: (value) => {
        log.opacity = value;
      },
      scale: (value) => {
        log.scale = value;
      },
      remove: () => {
        log.removed = true;
      },
    };
  };
  const stage = createGestureStage({
    pages: () => new Map([...pages].map(([id, nodes]) => [id, new Map(nodes)])),
    page: () => page,

    writeHolds: (next) => {
      css = next;
    },
    ghost: (box) => mark('ghost', box),
    marquee: (box) => mark('marquee', box),
    hand: (seed): Hand | null => (options.hand === false ? null : { from: { x: 300, y: 250 }, velocity: { x: 0, y: 0 }, zoom: 1, now, seed }),
    handFreeAt: () => Math.max(now, options.freeAt ?? 0),
    shutter: (nodeId, seq) => shutters.push({ nodeId, seq, at: now }),
    play: (path, after) => played.push({ path, after }),
    chromeAbove: () => 30,
    reduced: () => options.reduced === true,
    now: () => now,
    frame: (step) => {
      queued = step;
      return 1;
    },
    cancel: () => {
      queued = null;
    },
    timer: (run, ms) => {
      const entry = { at: now + ms, run, live: true };
      timers.push(entry);
      return entry;
    },
    clearTimer: (entry) => {
      if (entry !== null) (entry as { live: boolean }).live = false;
    },
  });
  const run = (ms: number): void => {
    const until = now + ms;
    while (now < until) {
      now += 16;
      for (const entry of timers) if (entry.live && entry.at <= now) {
        entry.live = false;
        entry.run();
      }
      const step = queued;
      queued = null;
      step?.();
    }
  };
  const change = (next: Map<string, Shown>): void => {
    pages.set(page, next);
    stage.canvasChanged();
  };
  const turn = (to: string, next?: Map<string, Shown>): void => {
    page = to;
    if (next !== undefined) pages.set(to, next);
    stage.canvasChanged();
  };
  const send = (gesture: OutsideAgentGesture): void => stage.gesture(gesture);
  const brace = (seq: number, kind: OutsideAgentChange, cursor?: false): void => send({ seq, kind: 'brace', change: kind, ...(cursor === undefined ? {} : { cursor }) });
  const land = (seq: number, kind: OutsideAgentChange, ok = true, nodeId: string | null = 'f1'): void => send({ seq, kind: 'land', change: kind, ok, nodeId });
  return { stage, run, change, turn, brace, land, send, shutters, css: () => css, marks, played, canvas };
}

const translateOf = (css: string, id: string): { x: number; y: number } | null => {
  const match = new RegExp(`data-id="${id}"\\][^{]*\\{[^}]*translate: (-?[\\d.e-]+)px (-?[\\d.e-]+)px`).exec(css);
  return match === null ? null : { x: Number(match[1]), y: Number(match[2]) };
};
const opacityOf = (css: string, id: string): number | null => {
  const match = new RegExp(`data-id="${id}"\\][^{]*\\{[^}]*opacity: ([\\d.e-]+)`).exec(css);
  return match === null ? null : Number(match[1]);
};

describe('the canvas holds what the person saw until the change plays (ONL-3478)', () => {
  test('a moved Frame stays where it was from the frame the move arrives, then glides under the hand to its new place', () => {
    const { run, change, brace, land, css, played } = rig();
    brace(1, 'move');
    change(new Map([['f1', shown(1_100, 600)], ['f2', shown(800, 100)]]));
    expect(translateOf(css(), 'f1')).toEqual({ x: -1_000, y: -500 });
    land(1, 'move');
    expect(played).toHaveLength(1);
    expect(played[0]!.after).toBe('f1');
    const seen: number[] = [];
    for (let ms = 0; ms < 3_000; ms += 16) {
      run(16);
      const t = translateOf(css(), 'f1');
      seen.push(t === null ? 0 : Math.hypot(t.x, t.y));
    }
    expect(Math.max(...seen)).toBeGreaterThan(1_000);
    expect(seen.some((d) => d > 100 && d < 1_000)).toBe(true);
    expect(css()).toBe('');
  });

  test('with no cursor on the page the Frame slides on its own', () => {
    const { run, change, brace, land, css, played } = rig({ hand: false });
    brace(1, 'move');
    change(new Map([['f1', shown(1_100, 600)], ['f2', shown(800, 100)]]));
    land(1, 'move');
    expect(played).toEqual([]);
    run(160);
    const mid = translateOf(css(), 'f1');
    expect(mid).not.toBeNull();
    expect(Math.abs(mid!.x)).toBeLessThan(1_000);
    run(1_000);
    expect(css()).toBe('');
  });

  test('a removed Frame leaves a ghost in the same frame, which fades once the change lands', () => {
    const { run, change, brace, land, marks } = rig();
    brace(1, 'remove');
    change(new Map([['f2', shown(800, 100)]]));
    expect(marks).toHaveLength(1);
    expect(marks[0]).toMatchObject({ kind: 'ghost', box: shown(100, 100).outer, opacity: 1, removed: false });
    run(400);
    expect(marks[0]!.removed).toBe(false);
    land(1, 'remove');
    run(100);
    expect(marks[0]!.opacity).toBeLessThan(1);
    run(400);
    expect(marks[0]!.removed).toBe(true);
  });

  test('a new Frame stays hidden until the hand has dragged its marquee out, then fades in', () => {
    const { run, change, brace, land, css, marks, played } = rig();
    brace(1, 'draw');
    const next = new Map([...rig().canvas(), ['f3', shown(1_500, 100)]]);
    change(next);
    expect(opacityOf(css(), 'f3')).toBe(0);
    land(1, 'draw', true, null);
    expect(played[0]!.after).toBe('f3');
    const marquee = marks.find((m) => m.kind === 'marquee')!;
    const widths: number[] = [];
    let hiddenWhileDrawn = true;
    for (let ms = 0; ms < 4_000; ms += 16) {
      run(16);
      if (marquee.opacity === 1 && !marquee.removed) {
        widths.push(marquee.box.width);
        if (opacityOf(css(), 'f3') !== 0) hiddenWhileDrawn = false;
      }
    }
    expect(widths.length).toBeGreaterThan(5);
    expect(widths[0]!).toBeLessThan(widths.at(-1)!);
    expect(widths.at(-1)!).toBeGreaterThan(390);
    expect(hiddenWhileDrawn).toBe(true);
    expect(marquee.removed).toBe(true);
    expect(css()).toBe('');
  });

  test('a duplicate, text or picture fades in without a marquee', () => {
    const { run, change, brace, land, css, marks, played } = rig();
    brace(1, 'appear');
    change(new Map([...rig().canvas(), ['f3', shown(1_500, 100)]]));
    land(1, 'appear');
    run(96);
    const mid = opacityOf(css(), 'f3');
    expect(mid).toBeGreaterThan(0);
    expect(mid).toBeLessThan(1);
    run(400);
    expect(css()).toBe('');
    expect(marks).toEqual([]);
    expect(played).toEqual([]);
  });

  test('a refused change lets go at once', () => {
    const { change, brace, land, css, marks } = rig();
    brace(1, 'remove');
    change(new Map([['f2', shown(800, 100)]]));
    land(1, 'remove', false);
    expect(css()).toBe('');
    expect(marks[0]!.removed).toBe(true);
  });

  test(`a change that never lands is let go after ${String(BRACE_LIMIT_MS)} ms, so nothing stays hidden or out of place`, () => {
    const { run, change, brace, css } = rig();
    brace(1, 'draw');
    change(new Map([...rig().canvas(), ['f3', shown(1_500, 100)]]));
    expect(css()).not.toBe('');
    run(BRACE_LIMIT_MS + 32);
    expect(css()).toBe('');
  });

  test('a newer change ends the one still playing at its end state', () => {
    const { run, change, brace, land, css } = rig();
    brace(1, 'move');
    change(new Map([['f1', shown(1_100, 600)], ['f2', shown(800, 100)]]));
    land(1, 'move');
    run(100);
    brace(2, 'appear');
    expect(css()).toBe('');
  });

  test('a land that arrives before the canvas has the change plays once the change arrives', () => {
    const { change, brace, land, css, played } = rig();
    brace(1, 'move');
    land(1, 'move');
    expect(played).toEqual([]);
    change(new Map([['f1', shown(1_100, 600)], ['f2', shown(800, 100)]]));
    expect(played).toHaveLength(1);
    expect(translateOf(css(), 'f1')).toEqual({ x: -1_000, y: -500 });
  });

  test('once a change has played, later changes on the canvas are left alone', () => {
    const { run, change, brace, land, css } = rig();
    brace(1, 'appear');
    change(new Map([...rig().canvas(), ['f3', shown(1_500, 100)]]));
    land(1, 'appear');
    run(600);
    change(new Map([...rig().canvas(), ['f3', shown(1_500, 100)], ['f4', shown(2_000, 100)]]));
    expect(css()).toBe('');
  });

  test('with Reduce motion nothing moves: a move lands in place, a new Frame only fades in, a ghost only fades', () => {
    const moved = rig({ reduced: true });
    moved.brace(1, 'move');
    moved.change(new Map([['f1', shown(1_100, 600)], ['f2', shown(800, 100)]]));
    moved.land(1, 'move');
    expect(moved.css()).toBe('');
    expect(moved.played).toEqual([]);

    const drawn = rig({ reduced: true });
    drawn.brace(1, 'draw');
    drawn.change(new Map([...rig().canvas(), ['f3', shown(1_500, 100)]]));
    drawn.land(1, 'draw', true, null);
    expect(drawn.marks).toEqual([]);
    expect(drawn.played).toEqual([]);
    drawn.run(96);
    expect(opacityOf(drawn.css(), 'f3')).toBeGreaterThan(0);

    const removed = rig({ reduced: true });
    removed.brace(1, 'remove');
    removed.change(new Map([['f2', shown(800, 100)]]));
    removed.land(1, 'remove');
    removed.run(500);
    expect(removed.marks[0]!.scale).toBe(1);
    expect(removed.marks[0]!.removed).toBe(true);
  });
});

describe('a gesture holds only what its own change did, whatever else happens on the canvas (ONL-3478)', () => {
  const start = (): Map<string, Shown> => new Map([['f1', shown(100, 100)], ['f2', shown(800, 100)]]);
  const watch = (r: ReturnType<typeof rig>, ms: number): { hidden: Set<string>; held: Set<string> } => {
    const hidden = new Set<string>();
    const held = new Set<string>();
    for (let t = 0; t < ms; t += 16) {
      r.run(16);
      for (const id of ['f1', 'f2', 'f3', 'f4']) {
        if (opacityOf(r.css(), id) === 0) hidden.add(id);
        if (translateOf(r.css(), id) !== null) held.add(id);
      }
    }
    return { hidden, held };
  };

  test('the person nudging another Frame during a glide is never held, and nothing is left out of place', () => {
    const r = rig();
    r.brace(1, 'move');
    r.change(new Map([['f1', shown(1_100, 600)], ['f2', shown(800, 100)]]));
    r.land(1, 'move');
    r.run(48);
    r.change(new Map([['f1', shown(1_100, 600)], ['f2', shown(850, 140)]]));
    expect(translateOf(r.css(), 'f2')).toBeNull();
    const seen = watch(r, BRACE_LIMIT_MS * 2);
    expect(seen.held.has('f2')).toBe(false);
    expect(r.css()).toBe('');
  });

  test('the person undoing a move mid-glide lets the Frame go at once, where it now is', () => {
    const r = rig();
    r.brace(1, 'move');
    r.change(new Map([['f1', shown(1_100, 600)], ['f2', shown(800, 100)]]));
    r.land(1, 'move');
    r.run(48);
    r.change(start());
    expect(translateOf(r.css(), 'f1')).toBeNull();
    watch(r, BRACE_LIMIT_MS * 2);
    expect(r.css()).toBe('');
  });

  test('a repeated canvas update after one new object has faded in never hides it again', () => {
    const r = rig();
    r.brace(1, 'draw');
    const next = new Map([...start(), ['f3', shown(1_500, 100)], ['f4', shown(2_000, 100)]]);
    r.change(next);
    r.land(1, 'draw', true, 'f3');
    r.run(300);
    expect(opacityOf(r.css(), 'f4')).toBeNull();
    r.change(new Map(next));
    expect(opacityOf(r.css(), 'f4')).toBeNull();
    const seen = watch(r, BRACE_LIMIT_MS * 2);
    expect(seen.hidden.has('f4')).toBe(false);
    expect(r.css()).toBe('');
  });

  test('another source adding an object after the change landed is never hidden', () => {
    const r = rig();
    r.brace(1, 'draw');
    r.change(new Map([...start(), ['f3', shown(1_500, 100)]]));
    r.land(1, 'draw', true, 'f3');
    r.run(100);
    r.change(new Map([...start(), ['f3', shown(1_500, 100)], ['f4', shown(2_000, 100)]]));
    const seen = watch(r, BRACE_LIMIT_MS * 2);
    expect(seen.hidden.has('f4')).toBe(false);
    expect(r.css()).toBe('');
  });

  test('a ghost that has faded never comes back on a later canvas update', () => {
    const r = rig();
    r.brace(1, 'remove');
    r.change(new Map([['f2', shown(800, 100)]]));
    r.land(1, 'remove');
    r.run(600);
    r.change(new Map([['f2', shown(800, 100)]]));
    expect(r.marks.filter((m) => !m.removed)).toEqual([]);
  });

  test('a removal the person undoes takes its ghost away at once', () => {
    const r = rig();
    r.brace(1, 'remove');
    r.change(new Map([['f2', shown(800, 100)]]));
    r.land(1, 'remove');
    r.change(start());
    expect(r.marks.filter((m) => !m.removed)).toEqual([]);
  });
});

describe('a page turn during a change is never read as objects added or removed (ONL-3478)', () => {
  test('a page turn before the change lands holds nothing from either page', () => {
    const r = rig();
    r.brace(1, 'remove');
    r.turn('p2');
    expect(r.marks).toEqual([]);
    expect(r.css()).toBe('');
  });

  test('a Frame created on the page the view turns to is the only one drawn out, and the marquee goes to it', () => {
    const r = rig();
    r.brace(1, 'draw');
    r.turn('p2', new Map([['g1', shown(100, 100)], ['g2', shown(800, 100)], ['g3', shown(1_500, 100)]]));
    expect(opacityOf(r.css(), 'g3')).toBe(0);
    expect(opacityOf(r.css(), 'g1')).toBeNull();
    r.land(1, 'draw', true, 'g3');
    expect(r.played.map((p) => p.after)).toEqual(['g3']);
    for (let t = 0; t < BRACE_LIMIT_MS; t += 16) r.run(16);
    expect(r.css()).toBe('');
  });

  test('the marquee goes to the node the tool made, never to another new one', () => {
    const r = rig();
    r.brace(1, 'draw');
    r.change(new Map([['f0', shown(-900, 100)], ['f1', shown(100, 100)], ['f2', shown(800, 100)], ['f3', shown(1_500, 100)]]));
    r.land(1, 'draw', true, 'f3');
    expect(r.played.map((p) => p.after)).toEqual(['f3']);
  });

  test('a page turn after the change landed ends the gesture with nothing held or ghosted', () => {
    const r = rig();
    r.brace(1, 'remove');
    r.change(new Map([['f2', shown(800, 100)]]));
    r.land(1, 'remove');
    r.turn('p2');
    expect(r.marks.filter((m) => !m.removed)).toEqual([]);
    expect(r.css()).toBe('');
  });
});

test("another session's change plays without the cursor: the Frame slides and the new one fades in with no marquee", () => {
  const moved = rig();
  moved.brace(1, 'move', false);
  moved.change(new Map([['f1', shown(1_100, 600)], ['f2', shown(800, 100)]]));
  moved.land(1, 'move');
  const drawn = rig();
  drawn.brace(1, 'draw', false);
  drawn.change(new Map([['f1', shown(100, 100)], ['f2', shown(800, 100)], ['f3', shown(1_500, 100)]]));
  drawn.land(1, 'draw', true, 'f3');
  expect([...moved.played, ...drawn.played]).toEqual([]);
  expect(drawn.marks).toEqual([]);
  for (const r of [moved, drawn]) {
    r.run(1_000);
    expect(r.css()).toBe('');
  }
});

describe("a capture's shutter", () => {
  test('flashes once the cursor has finished the lap it queued, not before', () => {
    const { run, send, shutters } = rig({ freeAt: 1_600 });
    send({ seq: 4, kind: 'shutter', nodeId: 'f1' });
    run(1_500);
    expect(shutters).toEqual([]);
    run(200);
    expect(shutters).toHaveLength(1);
    expect(shutters[0]).toMatchObject({ nodeId: 'f1', seq: 4 });
    expect(shutters[0]!.at).toBeGreaterThanOrEqual(1_600);
  });

  test('flashes at once when the cursor is still, and within the bound when its path runs long', () => {
    const still = rig();
    still.send({ seq: 1, kind: 'shutter', nodeId: 'f1' });
    still.run(16);
    expect(still.shutters).toHaveLength(1);
    const long = rig({ freeAt: 60_000 });
    long.send({ seq: 2, kind: 'shutter', nodeId: 'f1' });
    long.run(SHUTTER_WAIT_MAX_MS + 16);
    expect(long.shutters).toHaveLength(1);
  });
});
