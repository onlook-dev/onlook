import { pathEnd, planPath, type Box, type Point, type Segment } from './motion.js';

export const TRACE_LAP_MS = { min: 1_100, max: 2_200 } as const;

const DRIFT_PX = { mid: 7, swing: 6 } as const;
const STEP_PX = 22;
const ARC_STEPS = 5;
const CORNER_REACH_PX = 60;
const CORNER_SLOW = 0.6;
const OVERRUN = 0.06;

function hash(n: number, seed: number): number {
  const v = Math.sin(n * 12.9898 + seed * 78.233) * 43758.5453;
  return v - Math.floor(v);
}

interface Mark {
  /** Where on the edge, before the drift: a side point and its outward normal, or a corner and its angle. */
  base: Point;
  normal: Point;
  /** Distance along the lap, 0..1. */
  along: number;
  /** Screen px along the lap to the nearest corner. */
  toCorner: number;
}

/** Clockwise from the top-left corner: each side, then a quarter turn around the next corner. */
function marks(box: Box, zoom: number): Mark[] {
  const corners: Point[] = [
    { x: box.x + box.width, y: box.y },
    { x: box.x + box.width, y: box.y + box.height },
    { x: box.x, y: box.y + box.height },
    { x: box.x, y: box.y },
  ];
  const starts: Point[] = [corners[3]!, corners[0]!, corners[1]!, corners[2]!];
  const normals: Point[] = [{ x: 0, y: -1 }, { x: 1, y: 0 }, { x: 0, y: 1 }, { x: -1, y: 0 }];
  const arc = (Math.PI / 2) * DRIFT_PX.mid;
  const sides = [box.width, box.height, box.width, box.height].map((length) => length * zoom);
  const total = sides.reduce((sum, length) => sum + length + arc, 0);
  const out: Mark[] = [];
  let walked = 0;
  for (let side = 0; side < 4; side += 1) {
    const length = sides[side]!;
    const steps = Math.max(2, Math.min(40, Math.round(length / STEP_PX)));
    const from = starts[side]!;
    const to = corners[side]!;
    for (let k = 0; k < steps; k += 1) {
      const u = k / steps;
      const at = walked + u * length;
      out.push({ base: { x: from.x + (to.x - from.x) * u, y: from.y + (to.y - from.y) * u }, normal: normals[side]!, along: at / total, toCorner: Math.min(u * length, (1 - u) * length) });
    }
    walked += length;
    const a = Math.atan2(normals[side]!.y, normals[side]!.x);
    for (let k = 0; k < ARC_STEPS; k += 1) {
      const angle = a + ((Math.PI / 2) * k) / ARC_STEPS;
      out.push({ base: to, normal: { x: Math.cos(angle), y: Math.sin(angle) }, along: (walked + (arc * k) / ARC_STEPS) / total, toCorner: 0 });
    }
    walked += arc;
  }
  return out;
}

function drift(along: number, seed: number): number {
  const slow = Math.sin(2 * Math.PI * (2 * along + hash(seed, 31)));
  const quick = Math.sin(2 * Math.PI * (5 * along + hash(seed, 32)));
  return DRIFT_PX.mid + DRIFT_PX.swing * (0.6 * slow + 0.4 * quick);
}

/** One lap of `box`'s edge like a hand tracing it: rounded corners, a few px off the edge and wandering, slower into each corner, ending a little past where it began. */
export function tracePath(box: Box, from: Point, velocity: Point, options: { zoom: number; now: number; seed: number }): Segment[] {
  const { zoom, seed } = options;
  const loop = marks(box, zoom);
  const point = (mark: Mark, lapAlong: number): Point => {
    const off = drift(lapAlong, seed) / zoom;
    return { x: mark.base.x + mark.normal.x * off, y: mark.base.y + mark.normal.y * off };
  };
  const nearest = loop.reduce((best, mark, i) => {
    const p = point(mark, mark.along);
    const d = Math.hypot(p.x - from.x, p.y - from.y);
    return d < best.d ? { i, d } : best;
  }, { i: 0, d: Number.POSITIVE_INFINITY }).i;
  const count = Math.ceil(loop.length * (1 + OVERRUN));
  const order = Array.from({ length: count + 1 }, (_, k) => loop[(nearest + k) % loop.length]!);
  const points = order.map((mark) => point(mark, mark.along));
  const reach = planPath(from, velocity, points[0]!, { zoom, targetSize: 200, now: options.now, seed });
  const lapStart = (reach.length === 0 ? options.now : pathEnd(reach)) + 40;
  const lengths = points.slice(1).map((p, k) => Math.hypot(p.x - points[k]!.x, p.y - points[k]!.y) * zoom);
  const perimeter = lengths.reduce((sum, length) => sum + length, 0);
  const lapMs = Math.min(TRACE_LAP_MS.max, Math.max(TRACE_LAP_MS.min, 600 + 0.6 * perimeter)) * (1 + OVERRUN);
  const weights = lengths.map((length, k) => {
    const corner = Math.min(order[k]!.toCorner, order[k + 1]!.toCorner);
    return length / (1 - CORNER_SLOW * Math.exp(-(corner * corner) / (2 * CORNER_REACH_PX * CORNER_REACH_PX)));
  });
  const scale = lapMs / weights.reduce((sum, weight) => sum + weight, 0);
  const tangent = (k: number): Point => {
    const a = points[Math.max(0, k - 1)]!;
    const b = points[Math.min(points.length - 1, k + 1)]!;
    return { x: (b.x - a.x) / 6, y: (b.y - a.y) / 6 };
  };
  const segments: Segment[] = [];
  let at = lapStart;
  for (let k = 0; k < points.length - 1; k += 1) {
    const a = points[k]!;
    const b = points[k + 1]!;
    const ta = tangent(k);
    const tb = tangent(k + 1);
    const ms = weights[k]! * scale;
    segments.push({ from: a, c1: { x: a.x + ta.x, y: a.y + ta.y }, c2: { x: b.x - tb.x, y: b.y - tb.y }, to: b, startedAt: at, ms, linear: true });
    at += ms;
  }
  return [...reach, ...segments];
}
