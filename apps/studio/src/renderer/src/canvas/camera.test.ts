import { describe, expect, it } from 'bun:test';
import { DEFAULT_FRAME_SIZE, placeBeside, type PanelsState } from '@studio/events';
import { REGION } from '../layout.js';
import { cameraFollowingCover, cameraRevealingNode, restingFitOptions, type Camera } from './camera.js';
import { pageOpenCamera, type PlacedBox } from './mountFit.js';
import { hasClippedNodes } from './visibility.js';

const PANELS: PanelsState = { sidebar: 260, end: 300, code: 640 };

describe('panning to a newly duplicated frame', () => {
  const pane = { width: 1280, height: 900 };
  const cover = { start: 300, end: 300 };

  it('pans only as far as needed past the chat panel without changing zoom', () => {
    expect(cameraRevealingNode({ x: 0, y: 0, zoom: 1 },
      { x: 900, y: 200, width: 200, height: 300 }, pane, cover))
      .toEqual({ x: -168, y: 0, zoom: 1 });
  });

  it('leaves a fully visible frame and the current camera alone', () => {
    const camera = { x: 0, y: 0, zoom: 1 };
    expect(cameraRevealingNode(camera, { x: 400, y: 200, width: 200, height: 300 }, pane, cover)).toEqual(camera);
  });

  it('reveals a duplicated frame above the toolbar without changing its zoom', () => {
    const node = { x: 400, y: 700, width: 200, height: 100 };
    const camera = cameraRevealingNode({ x: 0, y: 0, zoom: 1 }, node, pane, cover);
    expect(camera.zoom).toBe(1);
    expect(camera.y + node.y + node.height).toBeLessThanOrEqual(pane.height - REGION.canvasToolbar - 48);
  });

  it('reveals a second large copy and an offscreen frame at 4x without zooming out', () => {
    for (const zoom of [1, 4]) {
      const camera = cameraRevealingNode({ x: 0, y: 0, zoom },
        { x: 3000, y: 0, width: 1400, height: 900 }, pane, cover);
      expect(camera.zoom).toBe(zoom);
      expect(camera.x + 3000 * zoom).toBe(348);
      expect(camera.x + 4400 * zoom).toBeGreaterThan(pane.width - cover.end);
    }
  });

  it('does not move a camera whose oversized frame already fills the visible pane', () => {
    const camera = { x: -1000, y: -1000, zoom: 4 };
    expect(cameraRevealingNode(camera, { x: 0, y: 0, width: 1400, height: 900 }, pane, cover)).toEqual(camera);
  });
});

const inset = (side: 'left' | 'right', view: 'designs' | 'code'): number =>
  Number.parseFloat(restingFitOptions({ view, panels: PANELS }).padding[side]);

/** What a frame at rest clears past the panel on that side. */
const clearance = (side: 'left' | 'right', view: 'designs' | 'code'): number =>
  inset(side, view) - (side === 'left' ? PANELS[view === 'code' ? 'code' : 'sidebar'] : PANELS.end);

describe('where a resting fit leaves a frame', () => {
  it('fits a Mobile Frame above the floating toolbar at different window heights', () => {
    for (const height of [720, 800, 864, 1000]) {
      const options = restingFitOptions({ view: 'designs', panels: PANELS });
      const camera = pageOpenCamera({
        boxes: [{ x: 0, y: 0, width: 390, height: 844 }],
        viewport: { width: 1280, height },
        zoom: { min: 0.1, max: options.maxZoom },
        padding: options.padding,
      });
      expect(camera).not.toBeNull();
      expect(camera!.y + 844 * camera!.zoom).toBeLessThanOrEqual(height - REGION.canvasToolbar);
    }
  });

  it('keeps a rail of extra clearance on the left, where the right side has none', () => {
    expect(clearance('left', 'designs') - clearance('right', 'designs')).toBe(REGION.rail);
    expect(clearance('left', 'code') - clearance('right', 'code')).toBe(REGION.rail);
  });

  it('clears the panel beside the rail rather than resting under it', () => {
    expect(clearance('left', 'designs')).toBeGreaterThan(REGION.rail);
    expect(clearance('left', 'code')).toBeGreaterThan(REGION.rail);
  });

  it('allows for the code view at its own width, not the designs view at theirs', () => {
    expect(inset('left', 'code') - inset('left', 'designs')).toBe(PANELS.code - PANELS.sidebar);
  });

  it('leaves the chat panel alone — nothing on the right moved with the view', () => {
    expect(inset('right', 'code')).toBe(inset('right', 'designs'));
    expect(inset('right', 'designs')).toBeGreaterThan(PANELS.end);
  });
});

describe('what the camera does when the left panel covers more or less canvas', () => {
  const CAMERA: Camera = { x: 120, y: 40, zoom: 0.8 };
  /** A frame's left edge in document coordinates, well clear of the panel to start with. */
  const EDGE = 500;
  const COVER = REGION.rail + PANELS.sidebar;

  /** How much canvas shows between the panel's inner edge and that frame's own. */
  const clearance = (camera: Camera, cover: number): number =>
    camera.x + EDGE * camera.zoom - cover;

  const widening = REGION.rail + PANELS.code - COVER;

  it('leaves a frame the same clearance after a switch to the code view', () => {
    expect(clearance(cameraFollowingCover(CAMERA, widening), COVER + widening)).toBeCloseTo(
      clearance(CAMERA, COVER),
    );
  });

  it('leaves it the same clearance through a drag, out and back', () => {
    const wider = cameraFollowingCover(CAMERA, 180);
    expect(clearance(wider, COVER + 180)).toBeCloseTo(clearance(CAMERA, COVER));
    expect(clearance(cameraFollowingCover(wider, -180), COVER)).toBeCloseTo(
      clearance(CAMERA, COVER),
    );
  });

  it('moves the canvas the way the panel edge moves, never against it', () => {
    expect(cameraFollowingCover(CAMERA, 180).x).toBeGreaterThan(CAMERA.x);
    expect(cameraFollowingCover(CAMERA, -180).x).toBeLessThan(CAMERA.x);
  });

  it('leaves the zoom and the vertical alone: this is a pan, not a fit', () => {
    const after = cameraFollowingCover(CAMERA, 180);
    expect(after.zoom).toBe(CAMERA.zoom);
    expect(after.y).toBe(CAMERA.y);
  });
});

describe('the camera Preview inherits from Design (ONL-3728)', () => {
  const pane = { width: 1440, height: 864 };
  const cover = { start: REGION.rail + PANELS.sidebar, end: PANELS.end };
  const options = restingFitOptions({ view: 'designs', panels: PANELS });
  const PHONE = { width: 390, height: 844 };

  const desktop: PlacedBox = { x: 0, y: 0, ...DEFAULT_FRAME_SIZE };
  const beside: PlacedBox = { ...placeBeside(desktop, PHONE, [desktop]), ...PHONE };
  const further: PlacedBox = { ...placeBeside(desktop, PHONE, [desktop, beside]), ...PHONE };

  const restingOver = (boxes: readonly PlacedBox[]): Camera =>
    pageOpenCamera({ boxes, viewport: pane, zoom: { min: 0.05, max: options.maxZoom }, padding: options.padding })!;

  const transform = (camera: Camera): readonly [number, number, number] => [camera.x, camera.y, camera.zoom];
  const flowNodes = (boxes: readonly PlacedBox[]) =>
    boxes.map((box) => ({ position: { x: box.x, y: box.y }, width: box.width, height: box.height }));

  /** Where a box's edges land on screen under a camera. */
  const edges = (camera: Camera, box: PlacedBox) => ({
    left: camera.x + box.x * camera.zoom,
    right: camera.x + (box.x + box.width) * camera.zoom,
  });

  it('is cut by the window after two reveals, having been hidden behind the left panel all along', () => {
    const opened = restingOver([desktop]);
    expect(edges(opened, desktop).left).toBeGreaterThanOrEqual(cover.start);

    const once = cameraRevealingNode(opened, beside, pane, cover);
    expect(edges(once, desktop).left).toBeLessThan(cover.start);
    expect(edges(once, desktop).left).toBeGreaterThan(0);

    const twice = cameraRevealingNode(once, further, pane, cover);
    expect(edges(twice, desktop).left).toBeLessThan(0);
    expect(hasClippedNodes(flowNodes([desktop, beside, further]), transform(twice), pane)).toBe(true);
  });

  it('shows every frame in full once the canvas places itself over the page again', () => {
    const boxes = [desktop, beside, further];
    const placed = restingOver(boxes);
    expect(hasClippedNodes(flowNodes(boxes), transform(placed), pane)).toBe(false);
    for (const box of boxes) {
      expect(edges(placed, box).left).toBeGreaterThanOrEqual(cover.start);
      expect(edges(placed, box).right).toBeLessThanOrEqual(pane.width - cover.end);
    }
  });

  it('leaves a camera that already shows both frames in full alone', () => {
    const boxes = [desktop, beside];
    expect(hasClippedNodes(flowNodes(boxes), transform(restingOver(boxes)), pane)).toBe(false);
  });

  it('leaves a person zoomed into one frame where they are: it is larger than the window, and the rest are away', () => {
    const close: Camera = { x: (pane.width - desktop.width) / 2, y: (pane.height - desktop.height) / 2, zoom: 1 };
    expect(edges(close, desktop).left).toBeLessThan(0);
    expect(hasClippedNodes(flowNodes([desktop, beside, further]), transform(close), pane)).toBe(false);
  });
});
