export type Point = { x: number; y: number };
export type Box = { x: number; y: number; width: number; height: number };
/** The part of the pane the person can see, in pane px: the panels cover the rest. */
export type View = { left: number; width: number; height: number };
export type Camera = { x: number; y: number; zoom: number };

export interface Segment {
  from: Point;
  c1: Point;
  c2: Point;
  to: Point;
  startedAt: number;
  ms: number;
  /** Runs at an even pace instead of easing in and out, for a piece of a longer stroke. */
  linear?: boolean;
}

function hash(n: number, seed: number): number {
  const v = Math.sin(n * 12.9898 + seed * 78.233) * 43758.5453;
  return v - Math.floor(v);
}

export function minimumJerk(t: number): number {
  const u = Math.min(1, Math.max(0, t));
  return u * u * u * (u * (u * 6 - 15) + 10);
}

export const toScreen = (camera: Camera, p: Point): Point => ({ x: p.x * camera.zoom + camera.x, y: p.y * camera.zoom + camera.y });
export const toCanvas = (camera: Camera, p: Point): Point => ({ x: (p.x - camera.x) / camera.zoom, y: (p.y - camera.y) / camera.zoom });

function bezier(segment: Segment, s: number): Point {
  const a = 1 - s;
  const b = a * a * a;
  const c = 3 * a * a * s;
  const d = 3 * a * s * s;
  const e = s * s * s;
  return {
    x: b * segment.from.x + c * segment.c1.x + d * segment.c2.x + e * segment.to.x,
    y: b * segment.from.y + c * segment.c1.y + d * segment.c2.y + e * segment.to.y,
  };
}

/** A hand aims at a spot, so a wide target counts as at most 200 screen px. */
function fittsMs(screenDistance: number, screenWidth: number): number {
  const index = Math.log2(screenDistance / Math.min(200, Math.max(24, screenWidth)) + 1);
  return Math.round(Math.min(1_500, Math.max(380, 250 + 170 * index)));
}

/** A bowed curve that leaves along the current velocity, with a short correction at the end of a long move. `screenTravel` is how far it shows moving when the camera carries it. */
export function planPath(
  from: Point,
  velocity: Point,
  to: Point,
  options: { zoom: number; targetSize: number; minMs?: number; screenTravel?: number; now: number; seed: number },
): Segment[] {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);
  if (distance < 1e-6) return [];
  const screenDistance = distance * options.zoom;
  const total = Math.max(options.minMs ?? 0, fittsMs(screenDistance, options.targetSize * options.zoom));
  const nx = -dy / distance;
  const ny = dx / distance;
  const side = hash(options.seed, 1) < 0.5 ? -1 : 1;
  const seen = Math.min(distance, (options.screenTravel ?? screenDistance) / options.zoom);
  const bow = side * seen * (0.08 + 0.07 * hash(options.seed, 2));
  const speed = Math.hypot(velocity.x, velocity.y);
  const lead = Math.min(distance / 3, speed * (total / 1_000) * 0.3);
  const c1 = {
    x: from.x + dx / 3 + nx * bow + (speed > 0 ? (velocity.x / speed) * lead : 0),
    y: from.y + dy / 3 + ny * bow + (speed > 0 ? (velocity.y / speed) * lead : 0),
  };
  const c2 = { x: from.x + (dx * 2) / 3 + nx * bow * 0.55, y: from.y + (dy * 2) / 3 + ny * bow * 0.55 };
  const corrects = seen * options.zoom > 280;
  if (!corrects) return [{ from, c1, c2, to, startedAt: options.now, ms: total }];
  const miss = ((hash(options.seed, 3) < 0.7 ? -1 : 1) * (0.03 + 0.04 * hash(options.seed, 4)) * seen) / distance;
  const end = { x: to.x + dx * miss + nx * seen * 0.015 * side, y: to.y + dy * miss + ny * seen * 0.015 * side };
  const mainMs = Math.round(total * 0.82);
  return [
    { from, c1, c2, to: end, startedAt: options.now, ms: mainMs },
    {
      from: end,
      c1: { x: end.x + (to.x - end.x) / 3, y: end.y + (to.y - end.y) / 3 },
      c2: { x: end.x + ((to.x - end.x) * 2) / 3, y: end.y + ((to.y - end.y) * 2) / 3 },
      to,
      startedAt: options.now + mainMs + 40,
      ms: Math.max(140, total - mainMs),
    },
  ];
}

export function pathEnd(path: readonly Segment[]): number {
  const last = path.at(-1);
  return last === undefined ? 0 : last.startedAt + last.ms;
}

export function pathAt(path: readonly Segment[], now: number): { pos: Point; done: boolean } {
  for (const segment of path) {
    if (now < segment.startedAt) return { pos: segment.from, done: false };
    const t = (now - segment.startedAt) / segment.ms;
    if (t < 1) return { pos: bezier(segment, segment.linear === true ? t : minimumJerk(t)), done: false };
  }
  const last = path.at(-1);
  return { pos: last?.to ?? { x: 0, y: 0 }, done: true };
}

/** Where a hand rests on an object when it names no point in it: its upper middle, different on each move. */
export function restingPoint(box: Box, seed: number, isPage: boolean): Point {
  const u = hash(seed, 21);
  const v = hash(seed, 22);
  if (isPage) return { x: box.x + box.width * (0.12 + 0.5 * u), y: box.y + box.height * (0.08 + 0.32 * v) };
  return { x: box.x + box.width * (0.2 + 0.6 * u), y: box.y + box.height * (0.35 + 0.3 * v) };
}

function coveredBy(camera: Camera, boxes: readonly Box[], clearance: number): (p: Point) => boolean {
  return (p) =>
    boxes.some((box) => {
      const left = box.x * camera.zoom + camera.x - clearance;
      const top = box.y * camera.zoom + camera.y - clearance;
      return p.x >= left && p.x <= left + box.width * camera.zoom + clearance * 2 && p.y >= top && p.y <= top + box.height * camera.zoom + clearance * 2;
    });
}

const PARK_GAP = 36;
const PARK_CLEARANCE = 28;
const LABEL_ROOM = 160;
const INSETS = [{ x: 72, y: 96 }, { x: 24, y: 56 }] as const;

/** A pane point just off `work`'s edge, on the side nearest `from`, in view and clear of the other boxes; null when no side has room. */
export function parkSpot(view: View, camera: Camera, work: Box, boxes: readonly Box[], from: Point): Point | null {
  const l = work.x * camera.zoom + camera.x;
  const t = work.y * camera.zoom + camera.y;
  const r = l + work.width * camera.zoom;
  const b = t + work.height * camera.zoom;
  const covered = coveredBy(camera, boxes, PARK_CLEARANCE);
  for (const inset of INSETS) {
    const minX = view.left + inset.x;
    const maxX = view.left + view.width - inset.x;
    const minY = inset.y;
    const maxY = view.height - inset.y;
    const along = (value: number, start: number, end: number, lo: number, hi: number): number => Math.min(Math.min(end, hi), Math.max(Math.max(start, lo), value));
    const candidates: Point[] = [
      { x: r + PARK_GAP, y: along(from.y, t + (b - t) * 0.3, b - (b - t) * 0.1, minY, maxY) },
      { x: along(from.x, l + (r - l) * 0.3, r - (r - l) * 0.1, minX, maxX), y: b + PARK_GAP },
      { x: l - PARK_GAP, y: along(from.y, t + (b - t) * 0.3, b - (b - t) * 0.1, minY, maxY) },
      { x: along(from.x, l + (r - l) * 0.3, r - (r - l) * 0.1, minX, maxX), y: t - PARK_GAP },
    ];
    const open = candidates.filter((p) => p.x >= minX && p.x <= maxX - LABEL_ROOM && p.y >= minY && p.y <= maxY && !covered(p));
    if (open.length > 0) return open.reduce((best, p) => (Math.hypot(p.x - from.x, p.y - from.y) < Math.hypot(best.x - from.x, best.y - from.y) ? p : best));
  }
  return null;
}

/** Where an arriving cursor first shows: on the view's edge, on the way in to `to`. */
export function arrivalSpot(view: View, to: Point, inset = 10): Point {
  const left = view.left + inset;
  const right = view.left + view.width - inset;
  const top = inset;
  const bottom = view.height - inset;
  const center = { x: view.left + view.width / 2, y: view.height / 2 };
  let dx = to.x - center.x;
  let dy = to.y - center.y;
  if (Math.hypot(dx, dy) < 1) {
    dx = 1;
    dy = 0.6;
  }
  const reach = Math.min(
    dx > 0 ? (right - center.x) / dx : dx < 0 ? (left - center.x) / dx : Number.POSITIVE_INFINITY,
    dy > 0 ? (bottom - center.y) / dy : dy < 0 ? (top - center.y) / dy : Number.POSITIVE_INFINITY,
  );
  return { x: center.x + dx * reach, y: center.y + dy * reach };
}
