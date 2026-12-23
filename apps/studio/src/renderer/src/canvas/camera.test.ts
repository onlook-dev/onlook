import { describe, expect, it } from 'bun:test';
import type { PanelsState } from '@studio/events';
import { REGION } from '../layout.js';
import { cameraFollowingCover, cameraRevealingNode, cameraShowingNode, restingFitOptions, type Camera } from './camera.js';
import { ZOOM_BOUNDS } from './model.js';
import { pageOpenCamera } from './mountFit.js';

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

describe('showing an object that has to come into view whole (ONL-3616)', () => {
  const pane = { width: 1280, height: 900 };
  const cover = { start: 300, end: 300 };
  const room = {
    width: pane.width - cover.start - cover.end - 96,
    height: pane.height - REGION.topBar - REGION.modeBand - REGION.canvasToolbar - 96,
  };
  /** Where the object sits on screen under a given camera. */
  const onScreen = (camera: Camera, node: { x: number; y: number; width: number; height: number }) => ({
    left: camera.x + node.x * camera.zoom,
    top: camera.y + node.y * camera.zoom,
    width: node.width * camera.zoom,
    height: node.height * camera.zoom,
  });

  it('brings a phone frame beside a desktop one fully inside the panels', () => {
    // The desktop frame fitted at 0.6; the phone lands past its right edge, off the pane entirely.
    const phone = { x: 1560, y: 0, width: 390, height: 844 };
    const camera = cameraShowingNode({ x: 348, y: 104, zoom: 0.6 }, phone, pane, cover);
    const seen = onScreen(camera, phone);
    expect(seen.left).toBeGreaterThanOrEqual(cover.start + 48 - 1e-9);
    expect(seen.left + seen.width).toBeLessThanOrEqual(pane.width - cover.end - 48 + 1e-9);
    expect(seen.top).toBeGreaterThanOrEqual(REGION.topBar + REGION.modeBand + 48 - 1e-9);
    expect(seen.top + seen.height).toBeLessThanOrEqual(pane.height - REGION.canvasToolbar - 48 + 1e-9);
  });

  it('leaves the camera alone when the new object already stands in the clear', () => {
    const camera = { x: 0, y: 0, zoom: 1 };
    expect(cameraShowingNode(camera, { x: 400, y: 200, width: 200, height: 300 }, pane, cover)).toEqual(camera);
  });

  it('zooms out until the whole object fits, and no further', () => {
    const node = { x: 400, y: 200, width: 1512, height: 982 };
    const camera = cameraShowingNode({ x: 0, y: 0, zoom: 1 }, node, pane, cover);
    expect(camera.zoom).toBeCloseTo(Math.min(room.width / node.width, room.height / node.height), 10);
    expect(node.width * camera.zoom).toBeLessThanOrEqual(room.width + 1e-9);
    expect(node.height * camera.zoom).toBeLessThanOrEqual(room.height + 1e-9);
  });

  it('never zooms in, whatever room the smaller object leaves', () => {
    for (const zoom of [0.2, 0.5, 0.9]) {
      expect(cameraShowingNode({ x: 0, y: 0, zoom }, { x: 0, y: 0, width: 40, height: 40 }, pane, cover).zoom)
        .toBe(zoom);
    }
  });

  it('keeps the object’s own corner where it stands when that corner already clears the panels', () => {
    const node = { x: 400, y: 200, width: 1512, height: 982 };
    const corner = { x: cover.start + 48, y: REGION.topBar + REGION.modeBand + 48 };
    const start = { x: corner.x - node.x, y: corner.y - node.y, zoom: 1 };
    const camera = cameraShowingNode(start, node, pane, cover);
    expect(camera.x + node.x * camera.zoom).toBeCloseTo(corner.x, 10);
    expect(camera.y + node.y * camera.zoom).toBeCloseTo(corner.y, 10);
  });

  it('keeps the corner of an object at negative coordinates, where the anchor term changes sign', () => {
    const node = { x: -2400, y: -1800, width: 1512, height: 982 };
    const corner = { x: cover.start + 48, y: REGION.topBar + REGION.modeBand + 48 };
    const start = { x: corner.x - node.x, y: corner.y - node.y, zoom: 1 };
    const camera = cameraShowingNode(start, node, pane, cover);
    expect(camera.zoom).toBeLessThan(1);
    expect(camera.x + node.x * camera.zoom).toBeCloseTo(corner.x, 10);
    expect(camera.y + node.y * camera.zoom).toBeCloseTo(corner.y, 10);
  });

  it('leaves a camera alone when the panels leave no room to fit anything into', () => {
    const camera = { x: 0, y: 0, zoom: 1 };
    const covered = { start: 700, end: 700 };
    expect(cameraShowingNode(camera, { x: 0, y: 0, width: 1512, height: 982 }, pane, covered)).toEqual(camera);
  });

  it('never asks for a zoom the canvas would refuse', () => {
    const covered = { start: 600, end: 580 };
    expect(cameraShowingNode({ x: 0, y: 0, zoom: 1 }, { x: 0, y: 0, width: 1512, height: 982 }, pane, covered).zoom)
      .toBe(ZOOM_BOUNDS.min);
  });

  it('keeps the zoom on a zero-sized box rather than dividing by it', () => {
    const camera = { x: 10, y: 20, zoom: 0.75 };
    expect(cameraShowingNode(camera, { x: 0, y: 0, width: 0, height: 0 }, pane, cover).zoom).toBe(0.75);
  });

  it('never answers a sane camera with a zoom the canvas cannot be panned back from', () => {
    const camera = { x: 10, y: 20, zoom: 0.75 };
    const hostile = [
      { x: 0, y: 0, width: Number.NaN, height: 844 },
      { x: 0, y: 0, width: 390, height: Number.NaN },
      { x: 0, y: 0, width: Number.POSITIVE_INFINITY, height: 844 },
      { x: 0, y: 0, width: -390, height: -844 },
    ];
    for (const node of hostile) {
      const zoom = cameraShowingNode(camera, node, pane, cover).zoom;
      expect(Number.isFinite(zoom) && zoom > 0).toBe(true);
    }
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
