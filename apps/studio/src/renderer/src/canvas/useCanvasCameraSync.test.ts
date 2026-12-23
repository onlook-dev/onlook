import { describe, expect, it } from 'bun:test';
import { REGION } from '../layout.js';
import type { FrameNode } from './model.js';
import { canvasFlyCommand, canvasFlyToBox, runCanvasZoomAction } from './useCanvasCameraSync.js';

describe('canvas camera synchronization decisions', () => {
  it('waits for the requested frame, then returns its box', () => {
    const nodes = [
      { id: 'a', position: { x: 10, y: 20 }, width: 300, height: 200 },
    ] as FrameNode[];
    expect(canvasFlyToBox({ id: 'missing', seq: 1 }, nodes)).toBeNull();
    expect(canvasFlyToBox({ id: 'a', seq: 1 }, nodes)).toEqual({ x: 10, y: 20, width: 300, height: 200 });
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

describe('what one fly request comes to (ONL-3662)', () => {
  const pane = { width: 1280, height: 900 };
  /** The rail and the Designs panel on the left, the chat panel on the right. */
  const cover = { start: REGION.rail + 260, end: 300 };
  const camera = { x: 0, y: 0, zoom: 1 };
  let measured = 0;
  const view = { camera, measurePane: () => { measured += 1; return pane; }, cover };
  const blind = { ...view, measurePane: () => null };
  const phone = { x: 400, y: 200, width: 402, height: 874 };
  const desktop = { x: 400, y: 200, width: 1512, height: 982 };

  /** The box's edges on screen under that camera. */
  const onScreen = (box: typeof phone, moved: { x: number; y: number; zoom: number }) => ({
    left: moved.x + box.x * moved.zoom,
    right: moved.x + (box.x + box.width) * moved.zoom,
    top: moved.y + box.y * moved.zoom,
    bottom: moved.y + (box.y + box.height) * moved.zoom,
  });

  it('brings a frame grown to Desktop width wholly clear of both panels', () => {
    const command = canvasFlyCommand('pan-to-fit', desktop, view);
    if (command.phase !== 'panned') throw new Error('expected the view to move');
    const edges = onScreen(desktop, command.camera);
    expect(edges.left).toBeGreaterThanOrEqual(cover.start);
    expect(edges.right).toBeLessThanOrEqual(pane.width - cover.end);
    expect(edges.top).toBeGreaterThanOrEqual(REGION.topBar + REGION.modeBand);
    expect(edges.bottom).toBeLessThanOrEqual(pane.height - REGION.canvasToolbar);
  });

  it('zooms out no further than that Desktop width needs', () => {
    const command = canvasFlyCommand('pan-to-fit', desktop, view);
    if (command.phase !== 'panned') throw new Error('expected the view to move');
    const room = pane.width - cover.start - cover.end;
    expect(command.camera.zoom).toBeGreaterThan((room - 2 * 48) / desktop.width - 1e-9);
    expect(command.camera.zoom).toBeLessThan(camera.zoom);
  });

  it('never zooms in when the frame shrinks back to a phone', () => {
    const away = { ...phone, x: 4000 };
    const command = canvasFlyCommand('pan-to-fit', away, { ...view, camera: { x: 0, y: 0, zoom: 0.4 } });
    if (command.phase !== 'panned') throw new Error('expected the view to move');
    expect(command.camera.zoom).toBe(0.4);
    const edges = onScreen(away, command.camera);
    expect(edges.right).toBeLessThanOrEqual(pane.width - cover.end);
  });

  it('spends a request for a frame already wholly in view, moving nothing', () => {
    expect(canvasFlyCommand('pan-to-fit', { x: 400, y: 200, width: 200, height: 300 }, view))
      .toEqual({ phase: 'spent' });
    expect(canvasFlyCommand('pan', { x: 400, y: 200, width: 200, height: 300 }, view))
      .toEqual({ phase: 'spent' });
  });

  it('keeps a plain pan at the zoom the person left, even where the frame cannot fit', () => {
    const command = canvasFlyCommand('pan', desktop, view);
    if (command.phase !== 'panned') throw new Error('expected the view to move');
    expect(command.camera.zoom).toBe(camera.zoom);
  });

  it('leaves the request standing when there is no pane to measure against', () => {
    expect(canvasFlyCommand('pan-to-fit', desktop, blind)).toEqual({ phase: 'unmeasured' });
    expect(canvasFlyCommand('pan', desktop, blind)).toEqual({ phase: 'unmeasured' });
  });

  it('flies to the middle, at the person’s zoom or low enough to show the whole frame', () => {
    expect(canvasFlyCommand('center', desktop, view)).toEqual({
      phase: 'flown',
      center: { x: 1156, y: 691 },
      zoom: 1,
    });
    const fitted = canvasFlyCommand('center-to-fit', desktop, view);
    if (fitted.phase !== 'flown') throw new Error('expected a flight');
    expect(fitted.zoom).toBeLessThan(1);
    expect(canvasFlyCommand('center-to-fit', desktop, blind)).toMatchObject({ zoom: 1 });
  });

  it('asks the layout for nothing when a plain centre is all that was requested', () => {
    measured = 0;
    canvasFlyCommand('center', desktop, view);
    expect(measured).toBe(0);
    canvasFlyCommand('center-to-fit', desktop, view);
    expect(measured).toBe(1);
  });
});
