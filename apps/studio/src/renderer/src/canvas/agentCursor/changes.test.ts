import { describe, expect, test } from 'bun:test';
import { diffShown, grabOffset, holdSheet, type Shown } from './changes.js';
import { carriedShare, dragPath } from './drag.js';
import { pathAt, pathEnd } from './motion.js';

const shown = (x: number, y: number): Shown => ({ at: { x, y }, outer: { x, y: y - 30, width: 400, height: 330 } });

describe("what an outside agent's change did to the page (ONL-3478)", () => {
  test('names the objects that moved, went and arrived, and nothing else', () => {
    const change = diffShown(
      new Map([['still', shown(0, 0)], ['moved', shown(100, 100)], ['gone', shown(500, 500)]]),
      new Map([['still', shown(0, 0)], ['moved', shown(150, 80)], ['new', shown(900, 0)]]),
    );
    expect(change.moved).toEqual([{ id: 'moved', back: { x: -50, y: 20 }, from: shown(100, 100).outer, to: shown(150, 80).outer }]);
    expect(change.gone).toEqual([{ id: 'gone', outer: shown(500, 500).outer }]);
    expect(change.added).toEqual([{ id: 'new', outer: shown(900, 0).outer }]);
  });

  test('holds each object by its id, and holds nothing when nothing is held', () => {
    const css = holdSheet(new Map([['a"b', { translate: { x: -5, y: 7 } }], ['c', { opacity: 0 }]]));
    expect(css).toContain('.react-flow__node[data-id="a\\"b"], [data-section-ground="a\\"b"] { translate: -5px 7px !important; }');
    expect(css).toContain('.react-flow__node[data-id="c"], [data-section-ground="c"] { opacity: 0 !important; }');
    expect(holdSheet(new Map())).toBe('');
  });

  test("holds a Section's ground with its node, which no longer carries it (ONL-3675)", () => {
    const css = holdSheet(new Map([['s', { translate: { x: 4, y: 0 } }]]));
    expect(css).toContain('[data-section-ground="s"]');
    expect(css.split('\n')).toHaveLength(1);
  });

  test('takes hold of a Frame by its title bar', () => {
    expect(grabOffset({ x: 0, y: 0, width: 400, height: 330 }, 30)).toEqual({ x: 56, y: 15 });
    expect(grabOffset({ x: 0, y: 0, width: 80, height: 40 }, 0)).toEqual({ x: 20, y: 10 });
  });
});

describe('the hand that carries an object (ONL-3478)', () => {
  const hand = { from: { x: 0, y: 0 }, velocity: { x: 0, y: 0 }, zoom: 1, now: 0, seed: 4 };
  const grab = { x: 300, y: 200 };
  const drop = { x: 900, y: 500 };

  test('reaches the object, takes hold, and carries it all the way', () => {
    const drag = dragPath(hand, grab, drop);
    expect(pathAt(drag.path, drag.dragStart).pos).toEqual(grab);
    expect(pathAt(drag.path, pathEnd(drag.path)).pos).toEqual(drop);
    expect(drag.dragEnd).toBe(pathEnd(drag.path));
  });

  test('the carried object leaves only once taken hold of and lands with the hand', () => {
    const drag = dragPath(hand, grab, drop);
    expect(carriedShare(drag, drag.dragStart - 1, grab, drop)).toBe(1);
    expect(carriedShare(drag, drag.dragEnd, grab, drop)).toBe(0);
    let last = 1;
    for (let at = drag.dragStart; at < drag.dragEnd; at += 16) {
      const share = carriedShare(drag, at, grab, drop);
      expect(share).toBeLessThanOrEqual(last + 0.05);
      last = share;
    }
  });

  test('a marquee is dragged straight, corner to corner, at its own pace', () => {
    const drag = dragPath(hand, grab, drop, 450);
    expect(drag.dragEnd - drag.dragStart).toBe(450);
    const mid = pathAt(drag.path, drag.dragStart + 225).pos;
    expect(Math.abs((mid.y - grab.y) / (mid.x - grab.x) - (drop.y - grab.y) / (drop.x - grab.x))).toBeLessThan(1e-6);
  });
});
