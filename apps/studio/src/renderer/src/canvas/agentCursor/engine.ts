import type { OutsideAgentPresence } from '@studio/events';
import type { Hand } from './drag.js';
import { carryCamera, fillCamera, flightCamera, followCamera, startCarry, travelMs, type Carry, type Flight } from './camera.js';
import { tracePath } from './trace.js';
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
  /** Whether the person follows the cursor, so its moves carry their view. */
  following: () => boolean;
  /** False while something else holds the camera, such as a capture. */
  cameraFree: () => boolean;
  setCamera: (camera: Camera) => void;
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
  /** The person pressed Follow: bring the cursor back into their view. */
  refollow: () => void;
  /** The view moved to another page: the next move enters from the view's edge instead of crossing pages. */
  enterFresh: () => void;
  /** Runs the cursor once round the edge of the object it is on, after any move still under way. */
  trace: (nodeId: string, seed: number) => void;
  /** The cursor as a hand that can carry something, or null while none shows or Reduce motion is on. */
  hand: (seed: number) => Hand | null;
  /** When the cursor's current travel ends. */
  freeAt: () => number;
  /** Plays a gesture's path; once done the cursor rests on `after`, and a following view keeps it in sight as any move does. The gesture itself starts no camera move. */
  play: (segments: Segment[], after: string | null) => void;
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
  let targetId: string | null = null;
  let moveEnd = 0;
  let landedMove: number | null = null;
  let parked = false;
  let lastTarget: Target | null = null;
  let fitSeen = 0;
  let carry: Carry | null = null;
  let flight: Flight | null = null;
  let carryGoal: Camera | null = null;
  let retarget: string | null = null;
  /** A read's lap plays to its end: a move that arrives during it waits here. */
  let lapEnd = 0;
  let waiting: OutsideAgentPresence | null = null;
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

  const busy = (now: number): boolean => now < pathEnd(path) || now < fade.startedAt + fade.ms || carry !== null || flight !== null;

  const moveCamera = (now: number): void => {
    if (!deps.following() || !deps.cameraFree()) {
      carry = null;
      flight = null;
      return;
    }
    if (carry !== null && pos !== null) {
      const moved = now >= moveEnd;
      const carried = moved ? carryCamera({ ...carry, progress: 1 }, pos) : carryCamera(carry, pos);
      deps.setCamera(carried.camera);
      carry = moved ? null : carried.carry;
      return;
    }
    if (flight !== null) {
      const flown = flightCamera(deps.view(), flight, now);
      deps.setCamera(flown.camera);
      if (flown.done) flight = null;
    }
  };

  const restOn = (nodeId: string, now: number): void => {
    retarget = null;
    const target = deps.target(nodeId);
    if (target === null || pos === null) return;
    lastTarget = target;
    targetId = nodeId;
    if (parked || flight !== null || !deps.following() || !deps.cameraFree()) return;
    const camera = deps.camera();
    const goal = followCamera(deps.view(), camera, target.outer, pos);
    if (goal !== null) flight = { from: camera, to: goal, startedAt: now, ms: deps.reduced() ? 0 : travelMs(camera, goal) };
  };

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
        if (retarget !== null) restOn(retarget, now);
      }
    }
    if (waiting !== null && now >= lapEnd) {
      const next = waiting;
      waiting = null;
      engine.apply(next);
    }
    moveCamera(now);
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

  const travel = (to: Point, target: Target, seed: number, maxMs?: number, view?: { camera: Camera; from: number }): void => {
    const now = view?.from ?? deps.now();
    const camera = view?.camera ?? deps.camera();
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
    moveEnd = pathEnd(path);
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

  const engine: CursorEngine = {
    attach(next) {
      element = next;
      paint(deps.now());
    },
    apply(presence) {
      if (presence !== null && presence.target !== null && deps.now() < lapEnd) {
        waiting = presence;
        wake();
        return;
      }
      waiting = null;
      if (presence === null || presence.target === null) {
        if (!leaving) leave();
        wake();
        return;
      }
      retarget = null;
      const target = deps.target(presence.target.nodeId);
      if (target === null) {
        if (pos !== null && !leaving) leave();
        wake();
        return;
      }
      targetId = presence.target.nodeId;
      const fitAsked = presence.fit !== fitSeen;
      fitSeen = presence.fit;
      const isNew = presence.move !== move || presence.parked !== parked || leaving || fitAsked;
      leaving = false;
      lastTarget = target;
      if (!isNew) return;
      move = presence.move;
      parked = presence.parked;
      const now = deps.now();
      const camera = deps.camera();
      const resting = restingPoint(target.box, presence.move, target.isPage);
      const goalCamera = presence.parked || !deps.following() || !deps.cameraFree()
        ? null
        : fitAsked
          ? fillCamera(deps.view(), camera, target.outer)
          : followCamera(deps.view(), camera, target.outer, resting);
      carry = null;
      flight = null;
      if (goalCamera !== null && pos === null) {
        const ms = deps.reduced() ? 0 : travelMs(camera, goalCamera);
        flight = { from: camera, to: goalCamera, startedAt: now, ms };
        travel(resting, target, presence.move, undefined, { camera: goalCamera, from: now + ms });
      } else {
        const goal = presence.parked ? (parkedPoint(target, pos ?? resting) ?? resting) : resting;
        const from = pos;
        travel(goal, target, presence.move);
        if (goalCamera !== null) {
          if (path.length > 0 && from !== null) {
            carry = startCarry(camera, goalCamera, from, goal);
            carryGoal = goalCamera;
          }
          else flight = { from: camera, to: goalCamera, startedAt: now, ms: deps.reduced() ? 0 : travelMs(camera, goalCamera) };
        }
      }
      if (fade.to < 1) fadeTo(1, deps.reduced() ? 0 : ARRIVE_FADE_MS, Math.max(now, fade.startedAt));
      wake();
    },
    refollow() {
      if (pos === null || lastTarget === null || parked || !deps.cameraFree()) return;
      const camera = deps.camera();
      const goal = followCamera(deps.view(), camera, lastTarget.outer, pos);
      if (goal === null) return;
      carry = null;
      flight = { from: camera, to: goal, startedAt: deps.now(), ms: deps.reduced() ? 0 : travelMs(camera, goal) };
      wake();
    },
    enterFresh() {
      lapEnd = 0;
      waiting = null;
      pos = null;
      last = null;
      path = [];
      carry = null;
      flight = null;
      leaving = false;
      move = null;
      fade = { from: 0, to: 0, startedAt: 0, ms: 0 };
      paint(deps.now());
    },
    trace(nodeId, seed) {
      if (pos === null || leaving || parked || nodeId !== targetId || lastTarget === null || deps.reduced()) return;
      const from = path.at(-1)?.to ?? pos;
      const still = path.length === 0 ? velocity : { x: 0, y: 0 };
      path = [...path, ...tracePath(lastTarget.outer, from, still, { zoom: deps.camera().zoom, now: Math.max(deps.now(), pathEnd(path)), seed })];
      lapEnd = pathEnd(path);
      wake();
    },
    hand(seed) {
      if (pos === null || leaving || deps.reduced()) return null;
      const now = deps.now();
      if (now >= lapEnd) return { from: pos, velocity, zoom: deps.camera().zoom, now, seed };
      return { from: path.at(-1)?.to ?? pos, velocity: { x: 0, y: 0 }, zoom: deps.camera().zoom, now: lapEnd, seed };
    },
    freeAt: () => Math.max(deps.now(), pathEnd(path)),
    play(segments, after) {
      if (pos === null || leaving || segments.length === 0) return;
      const now = deps.now();
      if (carry !== null && carryGoal !== null && deps.following() && deps.cameraFree()) flight = { from: deps.camera(), to: carryGoal, startedAt: now, ms: travelMs(deps.camera(), carryGoal) };
      carry = null;
      if (waiting !== null) {
        move = waiting.move;
        parked = waiting.parked;
        fitSeen = waiting.fit;
        waiting = null;
      }
      path = now < lapEnd ? [...path, ...segments] : segments;
      moveEnd = now;
      retarget = after;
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
  return engine;
}
