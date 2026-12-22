import type { CanvasPanSummary, PanKind } from '@studio/events';
import { overlapping, totals, type LongFrame } from './loaf.js';

export interface GestureStart {
  kind: PanKind;
  agentBusy: boolean;
  framesOnPage: number;
  framesVisible: number;
}

export function panKindOf(event: { type: string; ctrlKey?: boolean } | null | undefined, zoomHeld = false): PanKind | undefined {
  if (event === null || event === undefined) return undefined;
  if (event.type === 'wheel') {
    if (event.ctrlKey === true) return 'pinch';
    return zoomHeld ? 'wheel-zoom' : 'wheel';
  }
  return 'drag';
}

interface PanContext {
  replayRecording: boolean;
  windowMs: number;
  instrumentMs: number;
  /** The shortest frame interval this tab has seen in earlier windows; a window janked throughout cannot measure its own display. */
  bestFrameMs: number;
}

export interface PanWindow {
  begin(start: GestureStart, at: number): PanOwner;
  move(at: number): PanOwner | undefined;
  frame(at: number): void;
  end(owner?: PanOwner): void;
  noteLongFrame(frame: LongFrame): void;
  isOpen(): boolean;
  fastestInterval(): number;
  hasGestures(): boolean;
  summarize(context: PanContext): CanvasPanSummary;
}

export interface PanOwner { readonly id: number }

interface Gesture extends GestureStart {
  start: number;
  end: number;
  frameTimes: number[];
}

type GesturePhase = { phase: 'idle' } | { phase: 'active'; owner: PanOwner; gesture: Gesture };

/** A wheel gesture ends some time after its last move (React Flow waits for the wheel to go quiet); frames after the last move are not the pan's. */
const TAIL_ALLOWANCE_MS = 20;
/** A wheel or pinch whose end never arrives closes once the camera has been still this long; a drag ends on the window's mouseup instead, and may be held still. */
const STILL_GESTURE_MS = 1_000;

function largest(values: readonly number[]): number {
  let most = 0;
  for (const value of values) if (value > most) most = value;
  return most;
}

function percentile(sorted: readonly number[], rank: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil(rank * sorted.length) - 1)] ?? 0;
}

const MIN_INTERVALS_FOR_REFRESH = 10;
/** No display Studio runs on refreshes slower than 60 Hz. */
const SLOWEST_FRAME_MS = 1000 / 60;

export function createPanWindow(): PanWindow {
  const gestures: Gesture[] = [];
  const intervals: number[] = [];
  const longFrames = new Set<LongFrame>();
  let state: GesturePhase = { phase: 'idle' };
  const panIntervals: number[] = [];
  const zoomIntervals: number[] = [];
  let nextOwner = 0;
  const close = (owner?: PanOwner): void => {
    if (state.phase === 'idle' || (owner !== undefined && state.owner !== owner)) return;
    const closing = state.gesture;
    state = { phase: 'idle' };
    if (closing.end <= closing.start) return;
    closing.frameTimes = closing.frameTimes.filter((at) => at <= closing.end + TAIL_ALLOWANCE_MS);
    for (let index = 1; index < closing.frameTimes.length; index += 1) {
      const interval = closing.frameTimes[index]! - closing.frameTimes[index - 1]!;
      intervals.push(interval);
      (closing.kind === 'pinch' || closing.kind === 'wheel-zoom' ? zoomIntervals : panIntervals).push(interval);
    }
    gestures.push(closing);
  };

  return {
    begin(start, at) {
      if (state.phase === 'active' && state.gesture.kind === start.kind) return state.owner;
      close();
      const owner = { id: ++nextOwner };
      state = { phase: 'active', owner, gesture: { ...start, start: at, end: at, frameTimes: [] } };
      return owner;
    },
    move(at) {
      if (state.phase === 'idle') return undefined;
      state.gesture.end = at;
      return state.owner;
    },
    frame(at) {
      if (state.phase !== 'active') return;
      if (state.gesture.kind !== 'drag' && at - state.gesture.end > STILL_GESTURE_MS) close();
      else state.gesture.frameTimes.push(at);
    },
    end: close,
    noteLongFrame(frame) {
      const spans = state.phase === 'idle' ? gestures : [...gestures, { ...state.gesture, end: Infinity }];
      if (spans.some((gesture) => overlapping([frame], gesture.start, gesture.end).length > 0)) longFrames.add(frame);
    },
    isOpen: () => state.phase === 'active',
    fastestInterval: () =>
      intervals.length >= MIN_INTERVALS_FOR_REFRESH ? percentile([...intervals].sort((left, right) => left - right), 0.1) : Number.POSITIVE_INFINITY,
    hasGestures: () => gestures.length > 0,
    summarize(context) {
      const sortedIntervals = [...intervals].sort((left, right) => left - right);
      const sortedPan = [...panIntervals].sort((left, right) => left - right);
      const sortedZoom = [...zoomIntervals].sort((left, right) => left - right);
      const gestureMs = gestures.reduce((total, gesture) => total + (gesture.end - gesture.start), 0);
      const frames = gestures.reduce((total, gesture) => total + gesture.frameTimes.length, 0);
      const own = intervals.length >= MIN_INTERVALS_FOR_REFRESH ? percentile(sortedIntervals, 0.1) : Number.POSITIVE_INFINITY;
      const frameMs = Math.min(own, context.bestFrameMs, SLOWEST_FRAME_MS);
      const expected = gestureMs / frameMs;
      const loafs = totals([...longFrames]);
      const count = (pick: (gesture: Gesture) => boolean): number => gestures.filter(pick).length;
      const within = (low: number, high: number): number =>
        intervals.filter((interval) => interval >= low && interval < high).length;
      return {
        replay_recording: context.replayRecording,
        gestures: gestures.length,
        wheel_gestures: count((gesture) => gesture.kind === 'wheel' || gesture.kind === 'wheel-zoom'),
        pinch_gestures: count((gesture) => gesture.kind === 'pinch'),
        zoom_gestures: count((gesture) => gesture.kind === 'pinch' || gesture.kind === 'wheel-zoom'),
        drag_gestures: count((gesture) => gesture.kind === 'drag'),
        busy_gestures: count((gesture) => gesture.agentBusy),
        gesture_ms: Math.round(gestureMs),
        frames,
        dropped_pct: expected > 0 ? Math.round(Math.min(100, Math.max(0, (1 - frames / expected) * 100))) : 0,
        refresh_hz: Math.round(1000 / frameMs),
        lt_20: within(0, 20),
        from_20_to_33: within(20, 33),
        from_33_to_50: within(33, 50),
        from_50_to_100: within(50, 100),
        gte_100: within(100, Infinity),
        p95_interval_ms: Math.round(percentile(sortedIntervals, 0.95)),
        p50_interval_ms: Math.round(percentile(sortedIntervals, 0.5)),
        p99_interval_ms: Math.round(percentile(sortedIntervals, 0.99)),
        pan_intervals: panIntervals.length,
        pan_p50_interval_ms: Math.round(percentile(sortedPan, 0.5)),
        pan_p95_interval_ms: Math.round(percentile(sortedPan, 0.95)),
        pan_p99_interval_ms: Math.round(percentile(sortedPan, 0.99)),
        zoom_intervals: zoomIntervals.length,
        zoom_p50_interval_ms: Math.round(percentile(sortedZoom, 0.5)),
        zoom_p95_interval_ms: Math.round(percentile(sortedZoom, 0.95)),
        zoom_p99_interval_ms: Math.round(percentile(sortedZoom, 0.99)),
        max_interval_ms: Math.round(largest(intervals)),
        loaf_count: loafs.count,
        loaf_blocking_ms: Math.round(loafs.blockingMs),
        style_layout_ms: Math.round(loafs.styleLayoutMs),
        frames_on_page: largest(gestures.map((gesture) => gesture.framesOnPage)),
        frames_visible_max: largest(gestures.map((gesture) => gesture.framesVisible)),
        frames_visible_mean:
          gestures.length === 0
            ? 0
            : Math.round(gestures.reduce((total, gesture) => total + gesture.framesVisible, 0) / gestures.length),
        window_ms: Math.round(context.windowMs),
        instrument_ms: Math.round(context.instrumentMs),
      };
    },
  };
}

export interface FrameBox {
  position: { x: number; y: number };
  width?: number;
  height?: number;
  measured?: { width?: number; height?: number };
}

export function framesVisible(frames: readonly FrameBox[], view: { x: number; y: number; width: number; height: number }): number {
  return frames.filter((frame) => {
    const width = frame.measured?.width ?? frame.width ?? 0;
    const height = frame.measured?.height ?? frame.height ?? 0;
    return (
      frame.position.x < view.x + view.width &&
      frame.position.x + width > view.x &&
      frame.position.y < view.y + view.height &&
      frame.position.y + height > view.y
    );
  }).length;
}
