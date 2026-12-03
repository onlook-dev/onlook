import type { OutsideAgentPresence } from '@studio/events';
import { arrivalSpot, parkSpot, pathAt, pathEnd, planPath, restingPoint, toCanvas, toScreen, type Box, type Camera, type Point, type Segment, type View } from './motion.js';

const ARRIVE_FADE_MS = 220;
const LEAVE_FADE_MS = 280;
const LEAVE_OVERLAP_MS = 120;
const LEAVE_TRAVEL_MAX_MS = 750;
const HIDE_FADE_MS = 200;

export interface Target {
  box: Box;
  /** The box with any chrome drawn around it. */
  outer: Box;
  isPage: boolean;
}

export interface CursorDeps {
  camera: () => Camera;
  view: () => View;
  target: (nodeId: string) => Target | null;
  boxes: () => Box[];
  reduced: () => boolean;
  now: () => number;
  frame: (step: () => void) => number;
  cancel: (handle: number) => void;
  landed: (move: number) => void;
  gone: () => void;
}

interface Fade {
  from: number;
  to: number;
  startedAt: number;
  ms: number;
}

function fadeAt(fade: Fade, now: number): number {
  const t = fade.ms <= 0 ? 1 : Math.min(1, Math.max(0, (now - fade.startedAt) / fade.ms));
  const eased = fade.to > fade.from ? 1 - (1 - t) ** 3 : t * t;
  return fade.from + (fade.to - fade.from) * eased;
}

export interface CursorEngine {
  attach: (element: HTMLElement | null) => void;
  apply: (presence: OutsideAgentPresence | null) => void;
  /** The arrow's tip in pane px, or null while no cursor shows. */
  tip: () => Point | null;
  isMoving: () => boolean;
  dispose: () => void;
}

export function createCursorEngine(deps: CursorDeps): CursorEngine {
  let element: HTMLElement | null = null;
  let pos: Point | null = null;
  let last: { pos: Point; at: number } | null = null;
  let velocity: Point = { x: 0, y: 0 };
  let path: Segment[] = [];
  let fade: Fade = { from: 0, to: 0, startedAt: 0, ms: 0 };
  let leaving = false;
  let move: number | null = null;
  let landedMove: number | null = null;
  let parked = false;
  let lastTarget: Target | null = null;
  let handle = 0;

  const paint = (now: number): void => {
    if (element === null) return;
    if (pos === null) {
      element.style.opacity = '0';
      return;
    }
    element.style.transform = `translate(${String(pos.x)}px, ${String(pos.y)}px)`;
    element.style.opacity = String(fadeAt(fade, now));
  };

  const busy = (now: number): boolean => now < pathEnd(path) || now < fade.startedAt + fade.ms;

  const step = (): void => {
    handle = 0;
    const now = deps.now();
    if (path.length > 0) {
      const at = pathAt(path, now);
      pos = at.pos;
      if (last !== null && now > last.at) velocity = { x: ((pos.x - last.pos.x) * 1_000) / (now - last.at), y: ((pos.y - last.pos.y) * 1_000) / (now - last.at) };
      last = { pos, at: now };
      if (at.done) {
        path = [];
        velocity = { x: 0, y: 0 };
      }
    }
    if (path.length === 0 && move !== null && !leaving && landedMove !== move) {
      landedMove = move;
      deps.landed(move);
    }
    paint(now);
    if (leaving && !busy(now)) {
      leaving = false;
      pos = null;
      last = null;
      move = null;
      landedMove = null;
      paint(now);
      deps.gone();
      return;
    }
    if (busy(now)) handle = deps.frame(step);
  };

  const wake = (): void => {
    if (handle === 0) handle = deps.frame(step);
  };

  const fadeTo = (to: number, ms: number, startedAt: number): void => {
    const now = deps.now();
    fade = { from: fadeAt(fade, now), to, startedAt, ms };
  };

  const parkedPoint = (target: Target, from: Point): Point | null => {
    const camera = deps.camera();
    const others = deps.boxes().filter((box) => box.x !== target.outer.x || box.y !== target.outer.y);
    const spot = parkSpot(deps.view(), camera, target.outer, others, toScreen(camera, from));
    return spot === null ? null : toCanvas(camera, spot);
  };

  const travel = (to: Point, target: Target, seed: number, maxMs?: number): void => {
    const now = deps.now();
    const camera = deps.camera();
    if (pos === null) {
      pos = toCanvas(camera, arrivalSpot(deps.view(), toScreen(camera, to)));
      last = null;
      velocity = { x: 0, y: 0 };
      fadeTo(1, deps.reduced() ? 0 : ARRIVE_FADE_MS, now);
    }
    if (deps.reduced()) {
      pos = to;
      path = [];
      return;
    }
    const planned = planPath(pos, velocity, to, { zoom: camera.zoom, targetSize: Math.min(target.box.width, target.box.height), now, seed });
    path = maxMs === undefined || pathEnd(planned) - now <= maxMs ? planned : planPath(pos, velocity, to, { zoom: camera.zoom, targetSize: 1e6, now, seed });
  };

  const leave = (): void => {
    if (pos === null) {
      deps.gone();
      return;
    }
    leaving = true;
    const now = deps.now();
    const spot = lastTarget === null || deps.reduced() ? null : parkedPoint(lastTarget, pos);
    if (spot !== null && lastTarget !== null) {
      travel(spot, lastTarget, (move ?? 0) + 7, LEAVE_TRAVEL_MAX_MS);
      fadeTo(0, LEAVE_FADE_MS, Math.max(now, pathEnd(path) - LEAVE_OVERLAP_MS));
    } else {
      path = [];
      fadeTo(0, HIDE_FADE_MS, now);
    }
  };

  return {
    attach(next) {
      element = next;
      paint(deps.now());
    },
    apply(presence) {
      if (presence === null || presence.target === null) {
        if (!leaving) leave();
        wake();
        return;
      }
      const target = deps.target(presence.target.nodeId);
      if (target === null) {
        if (pos !== null && !leaving) leave();
        wake();
        return;
      }
      const isNew = presence.move !== move || presence.parked !== parked || leaving;
      leaving = false;
      lastTarget = target;
      if (!isNew) return;
      move = presence.move;
      parked = presence.parked;
      const resting = restingPoint(target.box, presence.move, target.isPage);
      const goal = presence.parked ? (parkedPoint(target, pos ?? resting) ?? resting) : resting;
      travel(goal, target, presence.move);
      if (fade.to < 1) fadeTo(1, deps.reduced() ? 0 : ARRIVE_FADE_MS, deps.now());
      wake();
    },
    tip: () => (pos === null || leaving ? null : toScreen(deps.camera(), pos)),
    isMoving: () => busy(deps.now()),
    dispose() {
      if (handle !== 0) deps.cancel(handle);
      handle = 0;
      element = null;
    },
  };
}
