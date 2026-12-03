import { beforeEach, describe, expect, it } from 'bun:test';
import type { OutsideAgentFollowChange, OutsideAgentPresence } from '@studio/events';
import type { CameraControls } from '../camera.js';
import { personCameraControls, stopFollowingOnCameraMove } from './personCamera.js';
import { receivePresence, resetAgentCursor, useAgentCursorStore } from './store.js';

const sent: OutsideAgentFollowChange[] = [];
Object.defineProperty(globalThis, 'window', {
  value: { studio: { outsideAgentFollow: (change: OutsideAgentFollowChange) => void sent.push(change) } },
  configurable: true,
  writable: true,
});

const presence: OutsideAgentPresence = { agent: 'codex', move: 1, target: { nodeId: 'f1' }, parked: false, say: null, working: false, fit: 0 };

function followed(): void {
  resetAgentCursor();
  receivePresence({ docId: 'doc', presence, following: true, intent: useAgentCursorStore.getState().intent });
}

const moved: string[] = [];
const controls: CameraControls = {
  fitAll: () => moved.push('fitAll'),
  placeOnOpen: () => moved.push('placeOnOpen'),
  fitSelection: () => moved.push('fitSelection'),
  zoomIn: () => moved.push('zoomIn'),
  zoomOut: () => moved.push('zoomOut'),
  zoomActual: () => moved.push('zoomActual'),
};

beforeEach(() => {
  sent.length = 0;
  moved.length = 0;
});

describe('a camera move the person makes ends following', () => {
  for (const name of ['fitAll', 'fitSelection', 'zoomIn', 'zoomOut', 'zoomActual'] as const) {
    it(`${name}, from a key, the menu or a Frame's chord, ends following and still moves the camera`, () => {
      followed();
      personCameraControls(controls)[name]();
      expect(useAgentCursorStore.getState().following).toBe(false);
      expect(sent).toEqual([{ docId: 'doc', intent: 1, following: false, why: 'zoom' }]);
      expect(moved).toEqual([name]);
    });
  }

  it("Onlook placing the canvas as a page opens leaves following on", () => {
    followed();
    personCameraControls(controls).placeOnOpen([]);
    expect(useAgentCursorStore.getState().following).toBe(true);
    expect(sent).toEqual([]);
  });

  it('a gesture on the pane ends following; a move with no event, as the follow engine makes, does not', () => {
    followed();
    stopFollowingOnCameraMove(null);
    expect(useAgentCursorStore.getState().following).toBe(true);
    stopFollowingOnCameraMove({ type: 'wheel', ctrlKey: true });
    expect(sent).toEqual([{ docId: 'doc', intent: 1, following: false, why: 'zoom' }]);
  });
});
