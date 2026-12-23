import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { takeComplaints } from '../testing/dom.js';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ReactFlowProvider } from '@xyflow/react';
import type { CanvasZoomCommand, OutsideAgentFollowChange, OutsideAgentPresence, StudioBridge } from '@studio/events';
import { mountHook } from '../testing/mountHook.js';
import { receivePresence, resetAgentCursor, useAgentCursorStore } from './agentCursor/store.js';
import { FollowOutline } from './agentCursor/FollowOutline.js';
import { useCameraControls, type CameraControls } from './camera.js';
import type { CanvasFlowNode } from './model.js';
import { useCanvasCameraSync } from './useCanvasCameraSync.js';

const follows: OutsideAgentFollowChange[] = [];
let zoomed: ((command: CanvasZoomCommand) => void) | null = null;
const previous = window.studio;
const presence: OutsideAgentPresence = { agent: 'codex', move: 1, target: { nodeId: 'a' }, parked: false, say: null, working: false, fit: 0 };

beforeEach(() => {
  follows.length = 0;
  window.studio = {
    ...previous,
    outsideAgentFollow: (change: OutsideAgentFollowChange) => void follows.push(change),
    onCanvasZoom: (listener: (command: CanvasZoomCommand) => void) => {
      zoomed = listener;
      return () => {
        zoomed = null;
      };
    },
  } as StudioBridge;
  resetAgentCursor();
  receivePresence({ docId: 'doc', presence, following: true, intent: 0 });
});

afterEach(() => {
  window.studio = previous;
  resetAgentCursor();
  expect(takeComplaints()).toEqual([]);
});

const still = (): void => undefined;
const controls: CameraControls = { fitAll: still, placeOnOpen: still, fitSelection: still, zoomIn: still, zoomOut: still, zoomActual: still };
const nodes = [{ id: 'a', position: { x: 0, y: 0 }, width: 400, height: 300 }] as CanvasFlowNode[];

function sync(flyTo: Parameters<typeof useCanvasCameraSync>[0]['flyTo']) {
  return {
    nodes,
    flyTo,
    cover: { start: 0, end: 0 },
    fitRequest: null,
    presentRequest: null,
    viewportRequest: null,
    getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
    setCenter: still,
    setViewport: still,
    zoomIn: still,
    zoomOut: still,
    zoomTo: still,
    camera: controls,
  };
}

describe("the person's own camera moves end following", () => {
  test('a Designs pick ends following only if it moves the camera', async () => {
    const pane = document.createElement('div');
    pane.className = 'react-flow';
    pane.getBoundingClientRect = () => new DOMRect(0, 0, 1200, 800);
    document.body.appendChild(pane);
    const hook = await mountHook(useCanvasCameraSync, sync(null));
    const request = { id: 'a', seq: 1, panOnly: true, source: 'designs' } as const;
    try {
      await hook.rerender({ ...sync(request), getViewport: () => ({ x: 400, y: 200, zoom: 1 }) });
      expect(follows).toEqual([]);

      await hook.rerender(sync({ ...request, seq: 2 }));
      expect(follows).toEqual([{ docId: 'doc', intent: 1, following: false, why: 'pan' }]);
    } finally {
      await hook.unmount();
      pane.remove();
    }
  });

  test('flying to an object the person picked from a list', async () => {
    const hook = await mountHook(useCanvasCameraSync, sync(null));
    expect(useAgentCursorStore.getState().following).toBe(true);
    await hook.rerender(sync({ id: 'a', seq: 1 }));
    expect(useAgentCursorStore.getState().following).toBe(false);
    expect(follows).toEqual([{ docId: 'doc', intent: 1, following: false, why: 'pan' }]);
    await hook.unmount();
  });

  test("a zoom command from the menu or a chord", async () => {
    const hook = await mountHook(useCanvasCameraSync, sync(null));
    await hook.settle(() => zoomed?.({ action: 'in' }));
    expect(follows).toEqual([{ docId: 'doc', intent: 1, following: false, why: 'zoom' }]);
    await hook.unmount();
  });

  test("the canvas's camera controls, the toolbar's and the shortcuts'", async () => {
    let made: CameraControls | null = null;
    function Controls(): null {
      made = useCameraControls();
      return null;
    }
    const container = document.createElement('div');
    document.body.appendChild(container);
    let root: Root | undefined;
    await act(async () => {
      root = createRoot(container);
      root.render(
        <ReactFlowProvider>
          <Controls />
        </ReactFlowProvider>,
      );
    });
    await act(async () => {
      made!.zoomActual();
    });
    expect(follows).toEqual([{ docId: 'doc', intent: 1, following: false, why: 'zoom' }]);
    await act(async () => {
      root?.unmount();
    });
    container.remove();
  });

  test('Escape, wherever focus is in the tab', async () => {
    const hook = await mountHook(() => FollowOutline(), undefined);
    await hook.settle(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
    expect(follows).toEqual([{ docId: 'doc', intent: 1, following: false, why: 'escape' }]);
    await hook.unmount();
  });
});
