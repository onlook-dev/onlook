import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { takeComplaints } from '../testing/dom.js';
import { mountHook } from '../testing/mountHook.js';
import { DEFAULT_FRAME_SIZE, PANEL_DEFAULTS, placeBeside, type StudioBridge } from '@studio/events';
import { REGION } from '../layout.js';
import { cameraRevealingNode, restingFitOptions, type Camera, type CameraControls } from './camera.js';
import { pageOpenCamera, type PlacedBox } from './mountFit.js';
import { ZOOM_BOUNDS, type CanvasFlowNode } from './model.js';
import { resetCanvasStoreForTests, useCanvasStore } from './store.js';
import { useCanvasCameraSync } from './useCanvasCameraSync.js';
import { hasClippedNodes } from './visibility.js';

const PANE = { width: 1440, height: 864 };
const COVER = { start: REGION.rail + PANEL_DEFAULTS.sidebar, end: PANEL_DEFAULTS.end };
const FIT = restingFitOptions({ view: 'designs', panels: PANEL_DEFAULTS });
const PHONE = { width: 390, height: 844 };
const desktop: PlacedBox = { x: 0, y: 0, ...DEFAULT_FRAME_SIZE };
const beside: PlacedBox = { ...placeBeside(desktop, PHONE, [desktop]), ...PHONE };
const further: PlacedBox = { ...placeBeside(desktop, PHONE, [desktop, beside]), ...PHONE };
const boxes = [desktop, beside, further];

const nodes = boxes.map((box, index) => ({
  id: `frame-${String(index)}`,
  position: { x: box.x, y: box.y },
  width: box.width,
  height: box.height,
})) as CanvasFlowNode[];

const restingOver = (over: readonly PlacedBox[]): Camera =>
  pageOpenCamera({ boxes: over, viewport: PANE, zoom: { min: ZOOM_BOUNDS.min, max: FIT.maxZoom }, padding: FIT.padding })!;

const still = (): void => undefined;
const outsideBridge = window.studio;
let placed: { count: number; duration: number | undefined };
let pane: HTMLDivElement;

beforeEach(() => {
  window.studio = { ...outsideBridge, onCanvasZoom: () => still } as StudioBridge;
  resetCanvasStoreForTests();
  placed = { count: 0, duration: undefined };
  pane = document.createElement('div');
  pane.className = 'react-flow';
  pane.getBoundingClientRect = () => new DOMRect(0, 0, PANE.width, PANE.height);
  document.body.appendChild(pane);
});

afterEach(() => {
  window.studio = outsideBridge;
  pane.remove();
  resetCanvasStoreForTests();
  expect(takeComplaints()).toEqual([]);
});

const controls = (): CameraControls => ({
  fitAll: still,
  placeOnOpen: (_nodes, options) => {
    placed = { count: placed.count + 1, duration: options?.duration };
  },
  fitSelection: still,
  zoomIn: still,
  zoomOut: still,
  zoomActual: still,
});

const sync = (camera: { x: number; y: number; zoom: number }) => ({
  nodes,
  flyTo: null,
  cover: { start: 319, end: 307 },
  fitRequest: null,
  presentRequest: useCanvasStore.getState().presentRequest,
  viewportRequest: null,
  getViewport: () => camera,
  setCenter: still,
  setViewport: still,
  zoomIn: still,
  zoomOut: still,
  zoomTo: still,
  camera: controls(),
});

/** What Onlook's own reveal pan leaves once two frames have arrived beside the first: it hangs past the window's left edge, where the left panel was hiding it. */
const CUT = cameraRevealingNode(
  cameraRevealingNode(restingOver([desktop]), beside, PANE, COVER),
  further,
  PANE,
  COVER,
);
const WHOLE = restingOver(boxes);
const transform = (camera: Camera): readonly [number, number, number] => [camera.x, camera.y, camera.zoom];

describe('what the canvas does with the camera Preview opens over (ONL-3728)', () => {
  test('the two cameras under test are what they claim', () => {
    expect(CUT.x + desktop.width * CUT.zoom).toBeGreaterThan(0);
    expect(CUT.x).toBeLessThan(0);
    expect(hasClippedNodes(nodes, transform(CUT), PANE)).toBe(true);
    expect(hasClippedNodes(nodes, transform(WHOLE), PANE)).toBe(false);
  });

  test('places itself over the page when a frame hangs past the window edge', async () => {
    const hook = await mountHook(useCanvasCameraSync, sync(CUT));
    try {
      await hook.settle(() => useCanvasStore.getState().setMode('interact'));
      await hook.rerender(sync(CUT));
      expect(placed.count).toBe(1);
      expect(placed.duration).toBeGreaterThan(0);
      expect(useCanvasStore.getState().presentRequest).toBeNull();
    } finally {
      await hook.unmount();
    }
  });

  test('leaves a camera that already shows every frame in full exactly where it is', async () => {
    const hook = await mountHook(useCanvasCameraSync, sync(WHOLE));
    try {
      await hook.settle(() => useCanvasStore.getState().setMode('interact'));
      await hook.rerender(sync(WHOLE));
      expect(placed.count).toBe(0);
      expect(useCanvasStore.getState().presentRequest).toBeNull();
    } finally {
      await hook.unmount();
    }
  });

  test('judges each opening of Preview, and only its openings', async () => {
    const hook = await mountHook(useCanvasCameraSync, sync(CUT));
    try {
      await hook.settle(() => useCanvasStore.getState().setMode('interact'));
      await hook.rerender(sync(CUT));
      await hook.settle(() => useCanvasStore.getState().setMode('design'));
      await hook.rerender(sync(CUT));
      expect(placed.count).toBe(1);

      await hook.settle(() => useCanvasStore.getState().setMode('interact'));
      await hook.rerender(sync(CUT));
      expect(placed.count).toBe(2);

      await hook.settle(() => useCanvasStore.getState().setMode('interact'));
      await hook.rerender(sync(CUT));
      expect(placed.count).toBe(2);
    } finally {
      await hook.unmount();
    }
  });

  test('drops a judgement Preview no longer owes once Design has the camera back', async () => {
    useCanvasStore.getState().setMode('interact');
    expect(useCanvasStore.getState().presentRequest).not.toBeNull();
    useCanvasStore.getState().setMode('design');
    expect(useCanvasStore.getState().presentRequest).toBeNull();

    const hook = await mountHook(useCanvasCameraSync, sync(CUT));
    try {
      expect(placed.count).toBe(0);
    } finally {
      await hook.unmount();
    }
  });

  test('leaves the camera alone while the pane is unmeasured', async () => {
    pane.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
    const hook = await mountHook(useCanvasCameraSync, sync(CUT));
    try {
      await hook.settle(() => useCanvasStore.getState().setMode('interact'));
      await hook.rerender(sync(CUT));
      expect(placed.count).toBe(0);
      expect(useCanvasStore.getState().presentRequest).toBeNull();
    } finally {
      await hook.unmount();
    }
  });
});
