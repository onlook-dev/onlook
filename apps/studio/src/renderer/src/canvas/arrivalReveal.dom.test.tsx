import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { CanvasCamera, StudioBridge } from '@studio/events';
import { takeComplaints } from '../testing/dom.js';
import { mountHook } from '../testing/mountHook.js';
import { REGION } from '../layout.js';
import { cameraShowingNode, type CameraControls } from './camera.js';
import type { CanvasFlowNode } from './model.js';
import { useCanvasStore } from './store.js';
import { useCanvasCameraSync } from './useCanvasCameraSync.js';

const PANE = { width: 1280, height: 900 };
const COVER = { start: 320, end: 300 };
const MARGIN = 48;

/** The desktop frame the view is sitting on, and the phone frame the agent placed past its right edge. */
const DESKTOP = { id: 'home', position: { x: 0, y: 0 }, width: 1440, height: 900 };
const PHONE = { id: 'phone', position: { x: 1560, y: 0 }, width: 390, height: 844 };
const nodes = [DESKTOP, PHONE] as CanvasFlowNode[];

const still = (): void => undefined;
const controls: CameraControls = { fitAll: still, placeOnOpen: still, fitSelection: still, zoomIn: still, zoomOut: still, zoomActual: still };

let pane: HTMLDivElement | undefined;
let installed: CanvasCamera[] = [];
let centered: { x: number; y: number; zoom: number }[] = [];
const bridge = window.studio;

beforeEach(() => {
  installed = [];
  centered = [];
  window.studio = { ...bridge, onCanvasZoom: () => () => undefined } as StudioBridge;
  pane = document.createElement('div');
  pane.className = 'react-flow';
  pane.getBoundingClientRect = () => new DOMRect(0, 0, PANE.width, PANE.height);
  document.body.appendChild(pane);
});

afterEach(() => {
  window.studio = bridge;
  useCanvasStore.setState({ flyTo: null, isSpacePanning: false });
  pane?.remove();
  pane = undefined;
  expect(takeComplaints()).toEqual([]);
});

/** The camera a canvas fitted on the desktop frame alone is left at. */
const SITTING: CanvasCamera = { x: COVER.start + MARGIN, y: REGION.topBar + REGION.modeBand + MARGIN, zoom: 0.42 };

function sync(flyTo: Parameters<typeof useCanvasCameraSync>[0]['flyTo'], camera: CanvasCamera) {
  return {
    nodes,
    flyTo,
    cover: COVER,
    fitRequest: null,
    viewportRequest: null,
    getViewport: () => camera,
    setCenter: (x: number, y: number, options: { zoom: number }) => centered.push({ x, y, zoom: options.zoom }),
    setViewport: (next: CanvasCamera) => installed.push(next),
    zoomIn: still,
    zoomOut: still,
    zoomTo: still,
    camera: controls,
  };
}

test('the canvas installs the reveal that shows an arriving phone frame (ONL-3616)', async () => {
  const hook = await mountHook(useCanvasCameraSync, sync(null, SITTING));
  try {
    await hook.rerender(sync({ id: 'phone', seq: 1, move: 'pan-to-fit', by: 'onlook' }, SITTING));

    // Against the reveal itself, whose own tests hold it to the room past both panels: this is the wiring.
    expect(installed).toEqual([
      cameraShowingNode(SITTING, { ...PHONE.position, width: PHONE.width, height: PHONE.height }, PANE, COVER),
    ]);
    expect(installed[0]).not.toEqual(SITTING);
    expect(centered).toEqual([]);
  } finally {
    await hook.unmount();
  }
});

test('a reveal is dropped when the person takes the camera between the request and the move (ONL-3616)', async () => {
  const request = { id: 'phone', seq: 1, move: 'pan-to-fit', by: 'onlook' } as const;
  const hook = await mountHook(useCanvasCameraSync, sync(null, SITTING));
  try {
    useCanvasStore.setState({ flyTo: request, isSpacePanning: true });
    await hook.rerender(sync(request, SITTING));

    expect(installed).toEqual([]);
    expect(useCanvasStore.getState().flyTo).toBeNull();
  } finally {
    await hook.unmount();
  }
});

test('a reveal for an object the canvas is not showing gives up rather than waiting for one (ONL-3616)', async () => {
  const request = { id: 'gone', seq: 1, move: 'pan-to-fit', by: 'onlook' } as const;
  const hook = await mountHook(useCanvasCameraSync, sync(null, SITTING));
  try {
    useCanvasStore.setState({ flyTo: request });
    await hook.rerender(sync(request, SITTING));

    expect(installed).toEqual([]);
    expect(useCanvasStore.getState().flyTo).toBeNull();
  } finally {
    await hook.unmount();
  }
});

test('a centre-to-fit lowers the zoom until the whole object fits the pane', async () => {
  const close: CanvasCamera = { ...SITTING, zoom: 1.2 };
  const hook = await mountHook(useCanvasCameraSync, sync(null, close));
  try {
    await hook.rerender(sync({ id: 'phone', seq: 1, move: 'center-to-fit', by: 'person' }, close));

    // Against the pane's own shorter side, which the phone's height is measured into.
    expect(centered).toEqual([{ x: 1755, y: 422, zoom: (PANE.height * 0.8) / PHONE.height }]);
    expect(installed).toEqual([]);
  } finally {
    await hook.unmount();
  }
});

test('an arrival the view is already showing moves the camera not at all', async () => {
  // The phone's own box already sits clear of both panels and both bands at this camera.
  const showing: CanvasCamera = { x: -536, y: 160, zoom: 0.6 };
  const hook = await mountHook(useCanvasCameraSync, sync(null, showing));
  try {
    await hook.rerender(sync({ id: 'phone', seq: 1, move: 'pan-to-fit', by: 'onlook' }, showing));

    expect(installed).toEqual([]);
    expect(centered).toEqual([]);
  } finally {
    await hook.unmount();
  }
});
