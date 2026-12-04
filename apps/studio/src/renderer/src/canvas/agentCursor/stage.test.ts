import { describe, expect, test } from 'bun:test';
import type { OutsideAgentChange, OutsideAgentGesture } from '@studio/events';
import type { Shown } from './changes.js';
import type { Hand } from './drag.js';
import type { Box, Segment } from './motion.js';
import { BRACE_LIMIT_MS, createGestureStage, type Mark } from './stage.js';

const shown = (x: number, y: number): Shown => ({ at: { x, y }, outer: { x, y: y - 30, width: 400, height: 330 } });

interface MarkLog {
  kind: 'ghost' | 'marquee';
  box: Box;
  opacity: number;
  scale: number;
  removed: boolean;
}

function rig(options: { reduced?: boolean; hand?: boolean } = {}) {
  let now = 0;
  let canvas = new Map<string, Shown>([['f1', shown(100, 100)], ['f2', shown(800, 100)]]);
  let css = '';
  const marks: MarkLog[] = [];
  const played: { path: Segment[]; after: string | null }[] = [];
  let queued: (() => void) | null = null;
  const timers: { at: number; run: () => void; live: boolean }[] = [];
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
    shown: () => canvas,
    writeHolds: (next) => {
      css = next;
    },
    ghost: (box) => mark('ghost', box),
    marquee: (box) => mark('marquee', box),
    hand: (seed): Hand | null => (options.hand === false ? null : { from: { x: 300, y: 250 }, velocity: { x: 0, y: 0 }, zoom: 1, now, seed }),
    handFreeAt: () => now,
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
    canvas = next;
    stage.docChanged();
  };
  const send = (gesture: OutsideAgentGesture): void => stage.gesture(gesture);
  const brace = (seq: number, kind: OutsideAgentChange): void => send({ seq, kind: 'brace', change: kind });
  const land = (seq: number, kind: OutsideAgentChange, ok = true, nodeId: string | null = 'f1'): void => send({ seq, kind: 'land', change: kind, ok, nodeId });
  return { stage, run, change, brace, land, css: () => css, marks, played, canvas: () => canvas };
}

const translateOf = (css: string, id: string): { x: number; y: number } | null => {
  const match = new RegExp(`data-id="${id}"\\] \\{[^}]*translate: (-?[\\d.e-]+)px (-?[\\d.e-]+)px`).exec(css);
  return match === null ? null : { x: Number(match[1]), y: Number(match[2]) };
};
const opacityOf = (css: string, id: string): number | null => {
  const match = new RegExp(`data-id="${id}"\\] \\{[^}]*opacity: ([\\d.e-]+)`).exec(css);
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
