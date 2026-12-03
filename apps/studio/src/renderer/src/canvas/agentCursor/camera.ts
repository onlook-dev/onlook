import { ZOOM_BOUNDS } from '../model.js';
import { minimumJerk, toScreen, type Box, type Camera, type Point, type View } from './motion.js';

const FIT_MARGIN = 0.8;

const clampZoom = (zoom: number): number => Math.min(ZOOM_BOUNDS.max, Math.max(ZOOM_BOUNDS.min, zoom));

function centeredOn(view: View, point: Point, zoom: number): Camera {
  return { x: view.left + view.width / 2 - point.x * zoom, y: view.height / 2 - point.y * zoom, zoom };
}

function viewCenter(view: View, camera: Camera): Point {
  return { x: (view.left + view.width / 2 - camera.x) / camera.zoom, y: (view.height / 2 - camera.y) / camera.zoom };
}

function fitting(view: View, box: Box, ceiling: number): number {
  if (box.width <= 0 || box.height <= 0) return ceiling;
  return clampZoom(Math.min(ceiling, (view.width * FIT_MARGIN) / box.width, (view.height * FIT_MARGIN) / box.height));
}

const middle = (box: Box): Point => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });

/** Fills the view with `box`, zooming in no further than 100% unless the view already was. */
export function fillCamera(view: View, camera: Camera, box: Box): Camera {
  return centeredOn(view, middle(box), fitting(view, box, Math.max(camera.zoom, 1)));
}

/** The camera that keeps the cursor's target in view, or null when the person can already see it. */
export function followCamera(view: View, camera: Camera, box: Box, point: Point): Camera | null {
  const inner = (value: number, start: number, length: number, share: number): boolean =>
    value >= start + (length * (1 - share)) / 2 && value <= start + (length * (1 + share)) / 2;
  const corner = toScreen(camera, { x: box.x, y: box.y });
  const far = toScreen(camera, { x: box.x + box.width, y: box.y + box.height });
  const boxShown = corner.x >= view.left && far.x <= view.left + view.width && corner.y >= 0 && far.y <= view.height;
  const at = toScreen(camera, point);
  const pointComfortable = inner(at.x, view.left, view.width, 0.8) && inner(at.y, 0, view.height, 0.8);
  const tooSmall = box.width * camera.zoom < view.width * 0.25 && box.height * camera.zoom < view.height * 0.25;
  if ((boxShown || pointComfortable) && !tooSmall) return null;
  const fit = fitting(view, box, Math.max(camera.zoom, 1));
  const zoom = tooSmall ? fit : Math.min(camera.zoom, fit);
  const fitsWhole = box.width * zoom <= view.width && box.height * zoom <= view.height;
  return centeredOn(view, fitsWhole ? middle(box) : point, zoom);
}

export interface Carry {
  from: Point;
  to: Point;
  screenFrom: Point;
  screenTo: Point;
  zoomFrom: number;
  zoomTo: number;
  progress: number;
}

export function startCarry(camera: Camera, goal: Camera, cursor: Point, target: Point): Carry {
  return { from: cursor, to: target, screenFrom: toScreen(camera, cursor), screenTo: toScreen(goal, target), zoomFrom: camera.zoom, zoomTo: goal.zoom, progress: 0 };
}

/** Anchored on the move's chord, not the cursor, so the cursor's bowed path shows on screen instead of as canvas sway. */
export function carryCamera(carry: Carry, cursor: Point): { camera: Camera; carry: Carry } {
  const dx = carry.to.x - carry.from.x;
  const dy = carry.to.y - carry.from.y;
  const span = dx * dx + dy * dy;
  const raw = span < 1e-9 ? 1 : ((cursor.x - carry.from.x) * dx + (cursor.y - carry.from.y) * dy) / span;
  const progress = Math.min(1, Math.max(carry.progress, raw));
  const zoom = Math.exp(Math.log(carry.zoomFrom) + (Math.log(carry.zoomTo) - Math.log(carry.zoomFrom)) * progress);
  const anchor = { x: carry.screenFrom.x + (carry.screenTo.x - carry.screenFrom.x) * progress, y: carry.screenFrom.y + (carry.screenTo.y - carry.screenFrom.y) * progress };
  const chord = { x: carry.from.x + dx * progress, y: carry.from.y + dy * progress };
  return { camera: { x: anchor.x - chord.x * zoom, y: anchor.y - chord.y * zoom, zoom }, carry: { ...carry, progress } };
}

export interface Flight {
  from: Camera;
  to: Camera;
  startedAt: number;
  ms: number;
}

export function flightCamera(view: View, flight: Flight, now: number): { camera: Camera; done: boolean } {
  const t = flight.ms <= 0 ? 1 : Math.min(1, (now - flight.startedAt) / flight.ms);
  if (t >= 1) return { camera: flight.to, done: true };
  const e = minimumJerk(t);
  const a = viewCenter(view, flight.from);
  const b = viewCenter(view, flight.to);
  const zoom = Math.exp(Math.log(flight.from.zoom) + (Math.log(flight.to.zoom) - Math.log(flight.from.zoom)) * e);
  return { camera: centeredOn(view, { x: a.x + (b.x - a.x) * e, y: a.y + (b.y - a.y) * e }, zoom), done: false };
}

export function travelMs(from: Camera, to: Camera): number {
  const pan = Math.min(1_400, Math.max(450, 1.25 * Math.hypot(to.x - from.x, to.y - from.y)));
  return Math.round(pan + 500 * Math.abs(Math.log(to.zoom / from.zoom)));
}
