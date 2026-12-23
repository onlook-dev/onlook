import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { CanvasCamera, StudioBridge } from '@studio/events';
import { takeComplaints } from '../testing/dom.js';
import { mountHook } from '../testing/mountHook.js';
import { REGION } from '../layout.js';
import type { CameraControls } from './camera.js';
import type { CanvasFlowNode } from './model.js';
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

test('the canvas shows an arriving phone frame whole, clear of both panels (ONL-3616)', async () => {
  const hook = await mountHook(useCanvasCameraSync, sync(null, SITTING));
  try {
    await hook.rerender(sync({ id: 'phone', seq: 1, move: 'pan-to-fit', by: 'onlook' }, SITTING));

    expect(installed).toHaveLength(1);
    const camera = installed[0]!;
    const seen = {
      left: camera.x + PHONE.position.x * camera.zoom,
      top: camera.y + PHONE.position.y * camera.zoom,
      width: PHONE.width * camera.zoom,
      height: PHONE.height * camera.zoom,
    };
    expect(seen.left).toBeGreaterThanOrEqual(COVER.start + MARGIN - 1e-9);
    expect(seen.left + seen.width).toBeLessThanOrEqual(PANE.width - COVER.end - MARGIN + 1e-9);
    expect(seen.top).toBeGreaterThanOrEqual(REGION.topBar + REGION.modeBand + MARGIN - 1e-9);
    expect(seen.top + seen.height).toBeLessThanOrEqual(PANE.height - REGION.canvasToolbar - MARGIN + 1e-9);
    expect(centered).toEqual([]);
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
