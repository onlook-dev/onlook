import { describe, expect, it } from 'bun:test';
import type { Rect } from './bounds.js';

const { boundsAtDrop, chooseBounds } = await import('./bounds.js');

const LAPTOP = { x: 0, y: 0, width: 1512, height: 944 };
const EXTERNAL = { x: -2560, y: -400, width: 2560, height: 1440 };
const LAPTOP_AREA = { x: 0, y: 25, width: 1512, height: 919 };
const PREVIEW = { width: 1100, height: 760 };

describe('chooseBounds', () => {
  it('rejects a rectangle whose display has been unplugged', () => {
    const saved = { x: -2000, y: -200, width: 1100, height: 700 };
    expect(chooseBounds(saved, [LAPTOP, EXTERNAL])).toEqual(saved);
    expect(chooseBounds(saved, [LAPTOP])).toBeUndefined();
  });

  it('keeps a rectangle hanging off an edge while enough remains reachable', () => {
    const saved = { x: 1300, y: 60, width: 1100, height: 700 };
    expect(chooseBounds(saved, [LAPTOP])).toEqual(saved);
  });

  it('rejects a degenerate or non-finite rectangle', () => {
    const nanFromDisk = JSON.parse(JSON.stringify({ x: NaN, y: 0, width: 1100, height: 700 })) as Rect;
    expect(chooseBounds({ x: 0, y: 0, width: 10, height: 10 }, [LAPTOP])).toBeUndefined();
    expect(chooseBounds(nanFromDisk, [LAPTOP])).toBeUndefined();
    expect(chooseBounds(undefined, [LAPTOP])).toBeUndefined();
  });
});

describe('boundsAtDrop', () => {
  it('puts the title bar at the drop point', () => {
    expect(boundsAtDrop({ x: 200, y: 100 }, PREVIEW, [LAPTOP_AREA])).toEqual({ x: 200, y: 100, width: 1100, height: 760 });
  });

  it('pushes a drop near the right and bottom edges back inside the work area', () => {
    expect(boundsAtDrop({ x: 1500, y: 900 }, PREVIEW, [LAPTOP_AREA])).toEqual({ x: 412, y: 184, width: 1100, height: 760 });
  });

  it('answers nothing for a point no work area holds', () => {
    expect(boundsAtDrop({ x: 4000, y: 300 }, PREVIEW, [LAPTOP_AREA])).toBeUndefined();
  });

  it('places the window on the display the point is over', () => {
    expect(boundsAtDrop({ x: -1200, y: 100 }, PREVIEW, [LAPTOP_AREA, EXTERNAL])).toEqual({ x: -1200, y: 100, width: 1100, height: 760 });
  });
});
