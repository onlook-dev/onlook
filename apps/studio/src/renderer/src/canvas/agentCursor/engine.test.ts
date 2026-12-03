import { describe, expect, test } from 'bun:test';
import type { OutsideAgentPresence } from '@studio/events';
import { createCursorEngine, type CursorDeps, type Target } from './engine.js';

const FRAME: Target = { box: { x: 100, y: 100, width: 400, height: 300 }, outer: { x: 100, y: 70, width: 400, height: 330 }, isPage: true };

function rig(options: { reduced?: boolean } = {}) {
  let now = 0;
  let queued: (() => void) | null = null;
  const landed: number[] = [];
  let gone = 0;
  const deps: CursorDeps = {
    camera: () => ({ x: 0, y: 0, zoom: 1 }),
    view: () => ({ left: 0, width: 1200, height: 800 }),
    target: (nodeId) => (nodeId === 'f1' ? FRAME : null),
    boxes: () => [FRAME.outer],
    reduced: () => options.reduced === true,
    now: () => now,
    frame: (step) => {
      queued = step;
      return 1;
    },
    cancel: () => {
      queued = null;
    },
    landed: (move) => landed.push(move),
    gone: () => {
      gone += 1;
    },
  };
  const engine = createCursorEngine(deps);
  const element = { style: {} as Record<string, string> };
  engine.attach(element as unknown as HTMLElement);
  const run = (ms: number): void => {
    const until = now + ms;
    while (now < until) {
      now += 16;
      const step = queued;
      queued = null;
      step?.();
    }
  };
  const tipAt = (): { x: number; y: number } | null => engine.tip();
  return { engine, element, run, landed, gone: () => gone, tipAt };
}

const at = (move: number, parked = false): OutsideAgentPresence => ({ agent: 'codex', move, target: { nodeId: 'f1' }, parked, say: null, working: false });

const inside = (p: { x: number; y: number }, box: Target['outer']): boolean => p.x >= box.x && p.x <= box.x + box.width && p.y >= box.y && p.y <= box.y + box.height;

describe('the agent cursor on the canvas', () => {
  test('arrives from the edge of the view, fading in, and lands on the object', () => {
    const { engine, element, run, landed, tipAt } = rig();
    engine.apply(at(1));
    run(16);
    const first = tipAt()!;
    expect(first.x <= 20 || first.x >= 1180 || first.y <= 20 || first.y >= 780).toBe(true);
    expect(Number(element.style['opacity'])).toBeLessThan(1);
    run(2_000);
    expect(landed).toEqual([1]);
    expect(Number(element.style['opacity'])).toBe(1);
    expect(inside(tipAt()!, FRAME.box)).toBe(true);
  });

  test('parks just off the object, not on it', () => {
    const { engine, run, tipAt } = rig();
    engine.apply(at(1));
    run(2_000);
    engine.apply(at(1, true));
    run(2_000);
    const parked = tipAt()!;
    expect(inside(parked, FRAME.outer)).toBe(false);
    expect(Math.hypot(parked.x - (FRAME.outer.x + FRAME.outer.width), 0)).toBeLessThan(200);
  });

  test('leaves by fading out, and says when it is gone', () => {
    const { engine, element, run, gone, tipAt } = rig();
    engine.apply(at(1));
    run(2_000);
    engine.apply(null);
    run(2_000);
    expect(gone()).toBe(1);
    expect(element.style['opacity']).toBe('0');
    expect(tipAt()).toBeNull();
  });

  test('with Reduce motion, it shows at its spot without travelling', () => {
    const { engine, run, landed, tipAt } = rig({ reduced: true });
    engine.apply(at(1));
    expect(inside(tipAt()!, FRAME.box)).toBe(true);
    run(32);
    expect(landed).toEqual([1]);
  });

  test('a move to an object on another page hides the cursor rather than pointing at nothing', () => {
    const { engine, run, gone } = rig();
    engine.apply(at(1));
    run(2_000);
    engine.apply({ ...at(2), target: { nodeId: 'elsewhere' } });
    run(1_000);
    expect(gone()).toBe(1);
  });
});
