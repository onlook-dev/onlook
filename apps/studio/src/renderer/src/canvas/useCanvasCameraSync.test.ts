import { describe, expect, it } from 'bun:test';
import type { FrameNode } from './model.js';
import { canvasFlyToBox, runCanvasZoomAction } from './useCanvasCameraSync.js';

describe('canvas camera synchronization decisions', () => {
  it('waits for the requested frame, then returns its box', () => {
    const nodes = [
      { id: 'a', position: { x: 10, y: 20 }, width: 300, height: 200 },
    ] as FrameNode[];
    expect(canvasFlyToBox({ id: 'missing' }, nodes)).toBeNull();
    expect(canvasFlyToBox({ id: 'a' }, nodes)).toEqual({ x: 10, y: 20, width: 300, height: 200 });
  });

  it('routes every zoom command explicitly', () => {
    const calls: string[] = [];
    const controls = {
      zoomIn: () => calls.push('in'),
      zoomOut: () => calls.push('out'),
      zoomActual: () => calls.push('reset'),
      fitAll: () => calls.push('fit'),
      fitSelection: () => calls.push('selection'),
    };
    for (const action of ['in', 'out', 'reset', 'fit', 'selection'] as const) {
      runCanvasZoomAction(action, controls);
    }
    expect(calls).toEqual(['in', 'out', 'reset', 'fit', 'selection']);
  });
});
