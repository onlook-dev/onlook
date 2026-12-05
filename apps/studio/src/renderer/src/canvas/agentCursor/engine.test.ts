import { describe, expect, test } from 'bun:test';
import type { OutsideAgentPresence } from '@studio/events';
import { createCursorEngine, type CursorDeps, type Target } from './engine.js';
import type { Camera } from './motion.js';

const FRAME: Target = { box: { x: 100, y: 100, width: 400, height: 300 }, outer: { x: 100, y: 70, width: 400, height: 330 }, isPage: true };
const FAR: Target = { box: { x: 4_000, y: 2_000, width: 400, height: 300 }, outer: { x: 4_000, y: 1_970, width: 400, height: 330 }, isPage: true };

function rig(options: { reduced?: boolean; following?: boolean; camera?: Camera } = {}) {
  let now = 0;
  let camera: Camera = options.camera ?? { x: 0, y: 0, zoom: 1 };
  const cameras: Camera[] = [];
  let queued: (() => void) | null = null;
  const landed: number[] = [];
  let gone = 0;
  const deps: CursorDeps = {
    camera: () => camera,
    view: () => ({ left: 0, width: 1200, height: 800 }),
    target: (nodeId) => (nodeId === 'f1' ? FRAME : nodeId === 'far' ? FAR : null),
    boxes: () => [FRAME.outer, FAR.outer],
    following: () => options.following === true,
    cameraFree: () => true,
    setCamera: (next) => {
      camera = next;
      cameras.push(next);
    },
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
  return { engine, element, run, landed, gone: () => gone, tipAt, cameras, camera: () => camera };
}

const at = (move: number, parked = false, nodeId = 'f1', fit = 0): OutsideAgentPresence => ({ agent: 'codex', move, target: { nodeId }, parked, say: null, working: false, fit });

const onScreen = (camera: Camera, box: Target['outer']): boolean =>
  box.x * camera.zoom + camera.x >= 0 && (box.x + box.width) * camera.zoom + camera.x <= 1200 && box.y * camera.zoom + camera.y >= 0 && (box.y + box.height) * camera.zoom + camera.y <= 800;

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

  test('while the person follows, a move to an object out of view eases their view there', () => {
    const { engine, run, cameras, camera } = rig({ following: true });
    engine.apply(at(1));
    run(2_000);
    engine.apply(at(2, false, 'far'));
    run(3_000);
    expect(onScreen(camera(), FAR.outer)).toBe(true);
    expect(cameras.length).toBeGreaterThan(10);
  });

  test('once the person stops following, the cursor moves and their view stays', () => {
    const { engine, run, cameras } = rig({ following: false });
    engine.apply(at(1));
    run(2_000);
    engine.apply(at(2, false, 'far'));
    run(3_000);
    expect(cameras).toEqual([]);
  });

  test('a parked cursor never moves the view', () => {
    const { engine, run, cameras } = rig({ following: true });
    engine.apply(at(1));
    run(2_000);
    const before = cameras.length;
    engine.apply(at(1, true));
    run(2_000);
    expect(cameras.length).toBe(before);
  });

  test('a fill request zooms in on an object the view already shows small, up to 100%', () => {
    const { engine, run, camera } = rig({ following: true, camera: { x: 300, y: 200, zoom: 0.8 } });
    engine.apply(at(1));
    run(2_000);
    expect(camera().zoom).toBe(0.8);
    engine.apply(at(2, false, 'f1', 1));
    run(3_000);
    expect(camera().zoom).toBe(1);
    expect(onScreen(camera(), FRAME.outer)).toBe(true);
  });

  test('after the view changes page, the cursor comes in from the edge instead of travelling from the old page', () => {
    const { engine, run, tipAt } = rig({ following: true });
    engine.apply(at(1));
    run(2_000);
    engine.enterFresh();
    engine.apply(at(2));
    run(16);
    const first = tipAt()!;
    expect(first.x <= 20 || first.x >= 1180 || first.y <= 20 || first.y >= 780).toBe(true);
  });

  test('a person zoomed far in still sees each object the agent moves to, and the view never zooms in further', () => {
    for (const zoom of [2, 3, 4]) {
      const { engine, run, camera } = rig({ following: true, camera: { x: -150 * zoom, y: -150 * zoom, zoom } });
      engine.apply(at(1));
      run(3_000);
      engine.apply(at(2, false, 'far'));
      run(4_000);
      expect(camera().zoom).toBeLessThanOrEqual(zoom);
      expect(onScreen(camera(), FAR.outer)).toBe(true);
    }
  });

  test('pressing Follow while zoomed far in eases out until the object shows', () => {
    const { engine, run, camera } = rig({ following: true, camera: { x: -1_000, y: -1_000, zoom: 4 } });
    engine.apply(at(1));
    run(3_000);
    engine.refollow();
    run(3_000);
    expect(onScreen(camera(), FRAME.outer)).toBe(true);
  });
});

const outsideBy = (p: { x: number; y: number }, box: Target['outer']): number =>
  Math.hypot(Math.max(box.x - p.x, 0, p.x - (box.x + box.width)), Math.max(box.y - p.y, 0, p.y - (box.y + box.height)));

describe('the trace a read plays (ONL-3478)', () => {
  test('once the cursor has reached the Frame, it runs round its edge and rests on it', () => {
    const { engine, run, tipAt, landed } = rig();
    engine.apply(at(1));
    engine.trace('f1', 1);
    let offEdge = 0;
    for (let ms = 0; ms < 5_000; ms += 16) {
      run(16);
      const tip = tipAt();
      if (tip !== null && outsideBy(tip, FRAME.outer) > 0.5 && outsideBy(tip, FRAME.outer) < 14) offEdge += 1;
    }
    expect(offEdge * 16).toBeGreaterThan(1_000);
    expect(landed).toEqual([1]);
    expect(outsideBy(tipAt()!, FRAME.outer)).toBeLessThan(14);
  });

  test('never moves the view: a carried move eases the view exactly as it would without the trace', () => {
    const plain = rig({ following: true });
    plain.engine.apply(at(1));
    plain.run(2_000);
    plain.engine.apply(at(2, false, 'far'));
    plain.run(6_000);
    const traced = rig({ following: true });
    traced.engine.apply(at(1));
    traced.run(2_000);
    traced.engine.apply(at(2, false, 'far'));
    traced.engine.trace('far', 2);
    traced.run(6_000);
    expect(traced.cameras).toEqual(plain.cameras);
  });

  test("plays nothing for an object the cursor is not on, nor with Reduce motion", () => {
    for (const [options, nodeId] of [[{}, 'far'], [{ reduced: true }, 'f1']] as const) {
      const { engine, run, tipAt } = rig(options);
      engine.apply(at(1));
      run(2_000);
      const rested = tipAt();
      engine.trace(nodeId, 1);
      run(3_000);
      expect(tipAt()).toEqual(rested);
    }
  });

  test('a move the agent makes straight after a read waits for the lap, then takes the cursor there', () => {
    const { engine, run, tipAt } = rig();
    engine.apply(at(1));
    run(2_000);
    engine.trace('f1', 1);
    run(48);
    engine.apply(at(2, false, 'far'));
    let laps = 0;
    for (let ms = 0; ms < 1_000; ms += 16) {
      run(16);
      const tip = tipAt();
      if (tip !== null && outsideBy(tip, FRAME.outer) > 0.5 && outsideBy(tip, FRAME.outer) < 14) laps += 1;
    }
    expect(laps * 16).toBeGreaterThan(500);
    run(6_000);
    expect(inside(tipAt()!, FAR.box)).toBe(true);
  });

  test("a change's gesture straight after a read starts where the lap ends, once it ends", () => {
    const { engine, run, tipAt } = rig();
    engine.apply(at(1));
    run(2_000);
    engine.trace('f1', 1);
    run(48);
    const hand = engine.hand(1)!;
    expect(hand.now).toBe(engine.freeAt());
    engine.play([line(hand.from, { x: 4_100, y: 2_050 }, hand.now, 600)], 'far');
    run(500);
    expect(outsideBy(tipAt()!, FRAME.outer)).toBeLessThan(14);
    run(4_000);
    expect(tipAt()).toEqual({ x: 4_100, y: 2_050 });
  });
});

const line = (from: { x: number; y: number }, to: { x: number; y: number }, startedAt: number, ms: number) => ({ from, c1: from, c2: to, to, startedAt, ms });

describe("a change's gesture played by the cursor (ONL-3478)", () => {
  test('the cursor plays the path, then rests on the object it carried', () => {
    const { engine, run, tipAt } = rig();
    engine.apply(at(1));
    run(2_000);
    const hand = engine.hand(1)!;
    engine.play([line(hand.from, { x: 4_100, y: 2_050 }, hand.now, 600)], 'far');
    run(1_000);
    expect(tipAt()).toEqual({ x: 4_100, y: 2_050 });
  });

  test('never moves the view of a person who is not following', () => {
    const { engine, run, cameras } = rig({ following: false });
    engine.apply(at(1));
    run(2_000);
    const hand = engine.hand(1)!;
    engine.play([line(hand.from, { x: 4_100, y: 2_050 }, hand.now, 600)], 'far');
    run(4_000);
    expect(cameras).toEqual([]);
  });

  test('a carried object still in view moves nothing; one carried out of view is followed as any move is', () => {
    const near = rig({ following: true });
    near.engine.apply(at(1));
    near.run(2_000);
    const before = near.cameras.length;
    const nearHand = near.engine.hand(1)!;
    near.engine.play([line(nearHand.from, { x: 300, y: 200 }, nearHand.now, 400)], 'f1');
    near.run(3_000);
    expect(near.cameras.length).toBe(before);

    const far = rig({ following: true });
    far.engine.apply(at(1));
    far.run(2_000);
    const farHand = far.engine.hand(1)!;
    far.engine.play([line(farHand.from, { x: 4_100, y: 2_050 }, farHand.now, 400)], 'far');
    far.run(4_000);
    expect(onScreen(far.camera(), FAR.outer)).toBe(true);
  });

  test('a follow already easing the view finishes there instead of stopping halfway', () => {
    const { engine, run, camera } = rig({ following: true });
    engine.apply(at(1));
    run(2_000);
    engine.apply(at(2, false, 'far'));
    run(64);
    const hand = engine.hand(2)!;
    engine.play([line(hand.from, hand.from, hand.now, 300)], null);
    run(4_000);
    expect(onScreen(camera(), FAR.outer)).toBe(true);
  });

  test('offers no hand with Reduce motion or with no cursor on the canvas', () => {
    expect(rig().engine.hand(1)).toBeNull();
    const reduced = rig({ reduced: true });
    reduced.engine.apply(at(1));
    expect(reduced.engine.hand(1)).toBeNull();
  });
});
