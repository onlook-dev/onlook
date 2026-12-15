import { expect, jest, test } from 'bun:test';
import type { CanvasDoc, CanvasNode } from '@studio/events';
import { readView, whenStill, type StillDeps } from './viewReading.js';

const text = (id: string, x: number, y: number): CanvasNode => ({ id, pageId: 'p1', name: id, x, y, width: 200, height: 100, order: 0, kind: 'text', content: { text: id } }) as unknown as CanvasNode;

const doc = {
  schemaVersion: 1,
  docId: 'd',
  revision: 1,
  pages: { p1: { id: 'p1', name: 'Home', order: 0 } },
  nodes: { whole: text('whole', 100, 100), part: text('part', 1_100, 100), away: text('away', 5_000, 100) },
} as unknown as CanvasDoc;

test("reads which objects the person sees, whole or in part, beside the panels that cover the canvas", () => {
  const answer = readView(7, {
    camera: { x: 0, y: 0, zoom: 1 },
    view: { left: 0, width: 1_200, height: 800 },
    doc,
    pageId: 'p1',
    presence: { agent: null, move: 3, target: { nodeId: 'whole' }, parked: false, say: null, working: false, fit: 0 },
    landedMove: 3,
    tip: { x: 150, y: 130 },
    windowShown: true,
    selected: { nodeIds: ['whole'], elements: [] },
  });
  expect(answer.selected).toEqual({ nodeIds: ['whole'], elements: [] });
  expect(answer.inView).toEqual([
    { id: 'whole', whole: true },
    { id: 'part', whole: false },
  ]);
  expect(answer.cursor).toEqual({ nodeId: 'whole', arrived: true, onScreen: true });
});

test('a cursor still travelling, or under a panel, is not reported as seen', () => {
  const answer = readView(8, {
    camera: { x: 0, y: 0, zoom: 1 },
    view: { left: 300, width: 900, height: 800 },
    doc,
    pageId: 'p1',
    presence: { agent: null, move: 4, target: { nodeId: 'whole' }, parked: false, say: null, working: false, fit: 0 },
    landedMove: 3,
    tip: { x: 150, y: 130 },
    windowShown: true,
    selected: { nodeIds: [], elements: [] },
  });
  expect(answer.cursor).toEqual({ nodeId: 'whole', arrived: false, onScreen: false });
  expect(answer.inView.find((entry) => entry.id === 'whole')).toBeUndefined();
});

function still(over: Partial<StillDeps>): { deps: StillDeps; frames: () => number } {
  let asked = 0;
  return {
    deps: {
      isMoving: () => true,
      isShown: () => true,
      frame: () => {
        asked += 1;
      },
      timer: (step, ms) => setTimeout(step, ms),
      now: () => Date.now(),
      ...over,
    },
    frames: () => asked,
  };
}

test('a window off screen answers at once, without waiting for a frame that will not come', async () => {
  const { deps, frames } = still({ isShown: () => false });
  await whenStill(deps);
  expect(frames()).toBe(0);
});

test('a window that stops painting mid-wait still answers within the bound', async () => {
  jest.useFakeTimers();
  try {
    const { deps } = still({});
    let answered = false;
    void whenStill(deps).then(() => {
      answered = true;
    });
    for (let step = 0; step < 60 && !answered; step += 1) {
      jest.advanceTimersByTime(50);
      await Promise.resolve();
      await Promise.resolve();
    }
    expect(answered).toBe(true);
  } finally {
    jest.useRealTimers();
  }
});
