import type { CanvasPanSummary, PanKind } from '@studio/events';
import { intervals, mergeIntervals, noteInterval, percentile, within, type Intervals } from './intervals.js';
import { overlapping, type LongFrame } from './loaf.js';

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

/** Frames later than the gesture's tail, waiting for the move that confirms them; a close discards them. */
interface Pending {
  frames: number;
  first: number;
  last: number;
  intervals: Intervals;
}

interface Gesture extends GestureStart {
  start: number;
  end: number;
  frames: number;
  lastFrame: number;
  intervals: Intervals;
  pending: Pending | undefined;
}

interface Span {
  start: number;
  end: number;
}

/** A wheel gesture ends some time after its last move (React Flow waits for the wheel to go quiet); frames after the last move are not the pan's. */
const TAIL_ALLOWANCE_MS = 20;
/** A wheel or pinch whose end never arrives closes once the camera has been still this long; a drag ends on the window's mouseup instead, and may be held still. */
const STILL_GESTURE_MS = 1_000;
/** A long frame can reach the window after its gesture closed, so the spans of this many recent gestures stay available to charge it to (ONL-3773). */
const GESTURE_SPANS_KEPT = 300;

const MIN_INTERVALS_FOR_REFRESH = 10;
/** No display Studio runs on refreshes slower than 60 Hz. */
const SLOWEST_FRAME_MS = 1000 / 60;

type GesturePhase = { phase: 'idle' } | { phase: 'active'; owner: PanOwner; gesture: Gesture };

export function createPanWindow(): PanWindow {
  const allIntervals = intervals();
  const panIntervals = intervals();
  const zoomIntervals = intervals();
  const spans: Span[] = [];
  const loafs = { count: 0, blockingMs: 0, styleLayoutMs: 0 };
  let state: GesturePhase = { phase: 'idle' };
  let nextOwner = 0;
  let gestures = 0;
  let wheelGestures = 0;
  let pinchGestures = 0;
  let zoomGestures = 0;
  let dragGestures = 0;
  let busyGestures = 0;
  let gestureMs = 0;
  let frames = 0;
  let framesOnPage = 0;
  let framesVisibleMax = 0;
  let framesVisibleTotal = 0;

  const commit = (gesture: Gesture, at: number): void => {
    if (gesture.frames > 0) noteInterval(gesture.intervals, at - gesture.lastFrame);
    gesture.frames += 1;
    gesture.lastFrame = at;
  };
  const confirmPending = (gesture: Gesture): void => {
    const waiting = gesture.pending;
    if (waiting === undefined || waiting.last > gesture.end + TAIL_ALLOWANCE_MS) return;
    gesture.pending = undefined;
    if (gesture.frames > 0) noteInterval(gesture.intervals, waiting.first - gesture.lastFrame);
    mergeIntervals(gesture.intervals, waiting.intervals);
    gesture.frames += waiting.frames;
    gesture.lastFrame = waiting.last;
  };
  const isZoom = (kind: PanKind): boolean => kind === 'pinch' || kind === 'wheel-zoom';
  const close = (owner?: PanOwner): void => {
    if (state.phase === 'idle' || (owner !== undefined && state.owner !== owner)) return;
    const closing = state.gesture;
    state = { phase: 'idle' };
    if (closing.end <= closing.start) return;
    gestures += 1;
    if (closing.kind === 'wheel' || closing.kind === 'wheel-zoom') wheelGestures += 1;
    if (closing.kind === 'pinch') pinchGestures += 1;
    if (isZoom(closing.kind)) zoomGestures += 1;
    if (closing.kind === 'drag') dragGestures += 1;
    if (closing.agentBusy) busyGestures += 1;
    gestureMs += closing.end - closing.start;
    frames += closing.frames;
    framesOnPage = Math.max(framesOnPage, closing.framesOnPage);
    framesVisibleMax = Math.max(framesVisibleMax, closing.framesVisible);
    framesVisibleTotal += closing.framesVisible;
    mergeIntervals(allIntervals, closing.intervals);
    mergeIntervals(isZoom(closing.kind) ? zoomIntervals : panIntervals, closing.intervals);
    spans.push({ start: closing.start, end: closing.end });
    if (spans.length > GESTURE_SPANS_KEPT) spans.shift();
  };
  const fastest = (): number =>
    allIntervals.count >= MIN_INTERVALS_FOR_REFRESH ? percentile(allIntervals, 0.1) : Number.POSITIVE_INFINITY;

  return {
    begin(start, at) {
      if (state.phase === 'active' && state.gesture.kind === start.kind) return state.owner;
      close();
      const owner = { id: ++nextOwner };
      state = {
        phase: 'active',
        owner,
        gesture: { ...start, start: at, end: at, frames: 0, lastFrame: at, intervals: intervals(), pending: undefined },
      };
      return owner;
    },
    move(at) {
      if (state.phase === 'idle') return undefined;
      state.gesture.end = at;
      confirmPending(state.gesture);
      return state.owner;
    },
    frame(at) {
      if (state.phase !== 'active') return;
      const gesture = state.gesture;
      if (gesture.kind !== 'drag' && at - gesture.end > STILL_GESTURE_MS) {
        close();
        return;
      }
      const waiting = gesture.pending;
      if (waiting === undefined) {
        if (at <= gesture.end + TAIL_ALLOWANCE_MS) commit(gesture, at);
        else gesture.pending = { frames: 1, first: at, last: at, intervals: intervals() };
        return;
      }
      noteInterval(waiting.intervals, at - waiting.last);
      waiting.frames += 1;
      waiting.last = at;
    },
    end: close,
    noteLongFrame(frame) {
      const overlaps = (start: number, end: number): boolean => overlapping([frame], start, end).length > 0;
      const charged =
        (state.phase === 'active' && overlaps(state.gesture.start, Infinity)) ||
        spans.some((span) => overlaps(span.start, span.end));
      if (!charged) return;
      loafs.count += 1;
      loafs.blockingMs += frame.blockingMs;
      loafs.styleLayoutMs += frame.styleLayoutMs;
    },
    isOpen: () => state.phase === 'active',
    fastestInterval: fastest,
    hasGestures: () => gestures > 0,
    summarize(context) {
      const frameMs = Math.min(fastest(), context.bestFrameMs, SLOWEST_FRAME_MS);
      const expected = gestureMs / frameMs;
      return {
        replay_recording: context.replayRecording,
        gestures,
        wheel_gestures: wheelGestures,
        pinch_gestures: pinchGestures,
        zoom_gestures: zoomGestures,
        drag_gestures: dragGestures,
        busy_gestures: busyGestures,
        gesture_ms: Math.round(gestureMs),
        frames,
        dropped_pct: expected > 0 ? Math.round(Math.min(100, Math.max(0, (1 - frames / expected) * 100))) : 0,
        refresh_hz: Math.round(1000 / frameMs),
        lt_20: within(allIntervals, 0, 20),
        from_20_to_33: within(allIntervals, 20, 33),
        from_33_to_50: within(allIntervals, 33, 50),
        from_50_to_100: within(allIntervals, 50, 100),
        gte_100: within(allIntervals, 100, Infinity),
        p95_interval_ms: Math.round(percentile(allIntervals, 0.95)),
        p50_interval_ms: Math.round(percentile(allIntervals, 0.5)),
        p99_interval_ms: Math.round(percentile(allIntervals, 0.99)),
        pan_intervals: panIntervals.count,
        pan_p50_interval_ms: Math.round(percentile(panIntervals, 0.5)),
        pan_p95_interval_ms: Math.round(percentile(panIntervals, 0.95)),
        pan_p99_interval_ms: Math.round(percentile(panIntervals, 0.99)),
        zoom_intervals: zoomIntervals.count,
        zoom_p50_interval_ms: Math.round(percentile(zoomIntervals, 0.5)),
        zoom_p95_interval_ms: Math.round(percentile(zoomIntervals, 0.95)),
        zoom_p99_interval_ms: Math.round(percentile(zoomIntervals, 0.99)),
        max_interval_ms: Math.round(allIntervals.largest),
        loaf_count: loafs.count,
        loaf_blocking_ms: Math.round(loafs.blockingMs),
        style_layout_ms: Math.round(loafs.styleLayoutMs),
        frames_on_page: framesOnPage,
        frames_visible_max: framesVisibleMax,
        frames_visible_mean: gestures === 0 ? 0 : Math.round(framesVisibleTotal / gestures),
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
