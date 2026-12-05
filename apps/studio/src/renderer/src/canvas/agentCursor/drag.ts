import { minimumJerk, pathAt, pathEnd, planPath, type Point, type Segment } from './motion.js';

export interface Hand {
  from: Point;
  velocity: Point;
  zoom: number;
  now: number;
  seed: number;
}

export interface Drag {
  path: Segment[];
  dragStart: number;
  dragEnd: number;
}

const GRAB_PAUSE_MS = 80;

function straight(from: Point, to: Point, startedAt: number, ms: number): Segment {
  return {
    from,
    c1: { x: from.x + (to.x - from.x) / 3, y: from.y + (to.y - from.y) / 3 },
    c2: { x: from.x + ((to.x - from.x) * 2) / 3, y: from.y + ((to.y - from.y) * 2) / 3 },
    to,
    startedAt,
    ms,
  };
}

/** Reach `grab`, hold a beat, then carry it to `drop`: bowed like a hand, or straight over `straightMs` (a marquee). */
export function dragPath(hand: Hand, grab: Point, drop: Point, straightMs?: number): Drag {
  const reach = planPath(hand.from, hand.velocity, grab, { zoom: hand.zoom, targetSize: 80, now: hand.now, seed: hand.seed });
  const dragStart = (reach.length === 0 ? hand.now : pathEnd(reach)) + GRAB_PAUSE_MS;
  const carry = straightMs !== undefined ? [straight(grab, drop, dragStart, straightMs)] : planPath(grab, { x: 0, y: 0 }, drop, { zoom: hand.zoom, targetSize: 200, now: dragStart, seed: hand.seed + 2 });
  const path = [...reach, ...(carry.length === 0 ? [straight(grab, drop, dragStart, 1)] : carry)];
  return { path, dragStart, dragEnd: pathEnd(path) };
}

/** How far a carried object still sits from where the document has it: 1 not moved yet, 0 landed. */
export function carriedShare(drag: Drag, now: number, grab: Point, drop: Point): number {
  if (now < drag.dragStart) return 1;
  if (now >= drag.dragEnd) return 0;
  const pos = pathAt(drag.path, now).pos;
  const dx = grab.x - drop.x;
  const dy = grab.y - drop.y;
  const span = dx * dx + dy * dy;
  if (span < 1e-9) return 0;
  return Math.min(1, Math.max(0, ((pos.x - drop.x) * dx + (pos.y - drop.y) * dy) / span));
}

/** With no hand on the canvas the object slides on its own, from 1 to 0 over `ms`. */
export function slideShare(startedAt: number, ms: number, now: number): number {
  return 1 - minimumJerk((now - startedAt) / Math.max(1, ms));
}
