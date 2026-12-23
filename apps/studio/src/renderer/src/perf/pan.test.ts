import type { CanvasPanSummary, PanKind } from '@studio/events';
import { describe, expect, it } from 'bun:test';
import { longFrame, overlapping, totals, type LongFrame } from './loaf.js';
import { createPanWindow, framesVisible, panKindOf, type GestureStart } from './pan.js';

const CONTEXT = { replayRecording: false, windowMs: 5000, instrumentMs: 1, bestFrameMs: Number.POSITIVE_INFINITY };
const START: GestureStart = { kind: 'wheel', agentBusy: false, framesOnPage: 4, framesVisible: 2 };

type Op =
  | { do: 'begin'; start: GestureStart; at: number }
  | { do: 'move'; at: number }
  | { do: 'frame'; at: number }
  | { do: 'loaf'; frame: LongFrame }
  | { do: 'end' };

interface Driven {
  begin(start: GestureStart, at: number): unknown;
  move(at: number): unknown;
  frame(at: number): void;
  noteLongFrame(frame: LongFrame): void;
  end(): void;
}

function drive(target: Driven, ops: readonly Op[]): void {
  for (const op of ops) {
    if (op.do === 'begin') target.begin(op.start, op.at);
    else if (op.do === 'move') target.move(op.at);
    else if (op.do === 'frame') target.frame(op.at);
    else if (op.do === 'loaf') target.noteLongFrame(op.frame);
    else target.end();
  }
}

/** The window as it was before it stopped keeping a timing per frame, so the summary can be held against it (ONL-3773). */
function retaining(): Driven & { summarize(context: typeof CONTEXT): CanvasPanSummary } {
  interface Held extends GestureStart { start: number; end: number; frameTimes: number[] }
  const gestures: Held[] = [];
  const longFrames = new Set<LongFrame>();
  const all: number[] = [];
  const pan: number[] = [];
  const zoom: number[] = [];
  let open: Held | undefined;
  const isZoom = (kind: PanKind): boolean => kind === 'pinch' || kind === 'wheel-zoom';
  const close = (): void => {
    const closing = open;
    open = undefined;
    if (closing === undefined || closing.end <= closing.start) return;
    closing.frameTimes = closing.frameTimes.filter((at) => at <= closing.end + 20);
    for (let index = 1; index < closing.frameTimes.length; index += 1) {
      const interval = closing.frameTimes[index]! - closing.frameTimes[index - 1]!;
      all.push(interval);
      (isZoom(closing.kind) ? zoom : pan).push(interval);
    }
    gestures.push(closing);
  };
  const at = (values: readonly number[], rank: number): number => {
    const sorted = [...values].sort((left, right) => left - right);
    if (sorted.length === 0) return 0;
    return sorted[Math.min(sorted.length - 1, Math.ceil(rank * sorted.length) - 1)] ?? 0;
  };
  const largest = (values: readonly number[]): number => values.reduce((most, value) => (value > most ? value : most), 0);
  return {
    begin(start, moment) {
      if (open?.kind === start.kind) return;
      close();
      open = { ...start, start: moment, end: moment, frameTimes: [] };
    },
    move(moment) {
      if (open !== undefined) open.end = moment;
    },
    frame(moment) {
      if (open === undefined) return;
      if (open.kind !== 'drag' && moment - open.end > 1_000) close();
      else open.frameTimes.push(moment);
    },
    noteLongFrame(frame) {
      const spans = open === undefined ? gestures : [...gestures, { ...open, end: Infinity }];
      if (spans.some((gesture) => overlapping([frame], gesture.start, gesture.end).length > 0)) longFrames.add(frame);
    },
    end: close,
    summarize(context) {
      const loafs = totals([...longFrames]);
      const gestureMs = gestures.reduce((total, gesture) => total + (gesture.end - gesture.start), 0);
      const frames = gestures.reduce((total, gesture) => total + gesture.frameTimes.length, 0);
      const own = all.length >= 10 ? at(all, 0.1) : Number.POSITIVE_INFINITY;
      const frameMs = Math.min(own, context.bestFrameMs, 1000 / 60);
      const expected = gestureMs / frameMs;
      const count = (pick: (gesture: Held) => boolean): number => gestures.filter(pick).length;
      const band = (low: number, high: number): number => all.filter((interval) => interval >= low && interval < high).length;
      return {
        replay_recording: context.replayRecording,
        gestures: gestures.length,
        wheel_gestures: count((gesture) => gesture.kind === 'wheel' || gesture.kind === 'wheel-zoom'),
        pinch_gestures: count((gesture) => gesture.kind === 'pinch'),
        zoom_gestures: count((gesture) => isZoom(gesture.kind)),
        drag_gestures: count((gesture) => gesture.kind === 'drag'),
        busy_gestures: count((gesture) => gesture.agentBusy),
        gesture_ms: Math.round(gestureMs),
        frames,
        dropped_pct: expected > 0 ? Math.round(Math.min(100, Math.max(0, (1 - frames / expected) * 100))) : 0,
        refresh_hz: Math.round(1000 / frameMs),
        lt_20: band(0, 20),
        from_20_to_33: band(20, 33),
        from_33_to_50: band(33, 50),
        from_50_to_100: band(50, 100),
        gte_100: band(100, Infinity),
        p95_interval_ms: Math.round(at(all, 0.95)),
        p50_interval_ms: Math.round(at(all, 0.5)),
        p99_interval_ms: Math.round(at(all, 0.99)),
        pan_intervals: pan.length,
        pan_p50_interval_ms: Math.round(at(pan, 0.5)),
        pan_p95_interval_ms: Math.round(at(pan, 0.95)),
        pan_p99_interval_ms: Math.round(at(pan, 0.99)),
        zoom_intervals: zoom.length,
        zoom_p50_interval_ms: Math.round(at(zoom, 0.5)),
        zoom_p95_interval_ms: Math.round(at(zoom, 0.95)),
        zoom_p99_interval_ms: Math.round(at(zoom, 0.99)),
        max_interval_ms: Math.round(largest(all)),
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

function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let drawn = Math.imul(state ^ (state >>> 15), 1 | state);
    drawn = (drawn + Math.imul(drawn ^ (drawn >>> 7), 61 | drawn)) ^ drawn;
    return ((drawn ^ (drawn >>> 14)) >>> 0) / 4294967296;
  };
}

const KINDS: readonly PanKind[] = ['wheel', 'pinch', 'drag', 'wheel-zoom'];

function gestureStream(random: () => number, jitter: boolean): Op[] {
  const ops: Op[] = [];
  const startOf = (kind: PanKind): GestureStart => ({
    kind,
    agentBusy: random() < 0.3,
    framesOnPage: 1 + Math.floor(random() * 12),
    framesVisible: Math.floor(random() * 6),
  });
  let at = 0;
  ops.push({ do: 'begin', start: startOf(KINDS[Math.floor(random() * KINDS.length)]!), at });
  for (let step = 0; step < 240; step += 1) {
    const draw = random();
    if (draw < 0.86) at += (1024 + Math.floor(random() * 1152)) / 128;
    else if (draw < 0.97) at += Math.floor(random() * 600) * 0.5;
    else at += 1_000 + Math.floor(random() * 4_000) * 0.5;
    if (jitter) at += random() / 64;
    if (random() < 0.78) ops.push({ do: 'move', at });
    ops.push({ do: 'frame', at });
    if (random() < 0.08) {
      const duration = 60 + Math.floor(random() * 80);
      ops.push({
        do: 'loaf',
        frame: longFrame({
          startTime: at - Math.floor(random() * 80),
          duration,
          blockingDuration: Math.floor(random() * 50),
          styleAndLayoutStart: at,
        }),
      });
    }
    if (random() < 0.05) {
      if (random() < 0.4) ops.push({ do: 'end' });
      ops.push({ do: 'begin', start: startOf(KINDS[Math.floor(random() * KINDS.length)]!), at });
    }
  }
  ops.push({ do: 'end' });
  return ops;
}


function pan(frameTimes: readonly number[], lastMove: number) {
  const window = createPanWindow();
  window.begin(START, 0);
  for (const at of frameTimes) {
    window.frame(at);
    if (at <= lastMove) window.move(at);
  }
  window.move(lastMove);
  window.end();
  return window;
}

describe('the pan window', () => {
  it('splits a scroll into a pinch and ignores the old scroll end', () => {
    const window = createPanWindow();
    const scroll = window.begin(START, 0);
    for (const at of [0, 16, 32]) { window.move(at); window.frame(at); }
    const pinch = window.begin({ ...START, kind: 'pinch' }, 64);
    for (const at of [64, 114]) { window.move(at); window.frame(at); }
    window.end(scroll);
    expect(window.isOpen()).toBe(true);
    for (const at of [164, 214]) { window.move(at); window.frame(at); }
    window.end(pinch);
    expect(window.summarize(CONTEXT)).toMatchObject({
      gestures: 2, wheel_gestures: 1, pinch_gestures: 1,
      pan_intervals: 2, pan_p95_interval_ms: 16, zoom_intervals: 3, zoom_p95_interval_ms: 50,
    });
  });
  it('reports pan and pinch percentiles separately with sample counts', () => {
    const window = pan([0, 16, 32, 48], 48);
    window.begin({ ...START, kind: 'pinch' }, 100);
    for (const at of [100, 150, 200, 250]) { window.move(at); window.frame(at); }
    window.end();
    expect(window.summarize(CONTEXT)).toMatchObject({
      pan_intervals: 3, pan_p50_interval_ms: 16, pan_p95_interval_ms: 16, pan_p99_interval_ms: 16,
      zoom_intervals: 3, zoom_p50_interval_ms: 50, zoom_p95_interval_ms: 50, zoom_p99_interval_ms: 50,
      p50_interval_ms: 16, p95_interval_ms: 50, p99_interval_ms: 50,
    });
  });

  it('reports distinct median and tail frame intervals for a whole window', () => {
    let elapsed = 0;
    const times = [0];
    for (let interval = 1; interval <= 100; interval += 1) { elapsed += interval; times.push(elapsed); }
    expect(pan(times, elapsed).summarize(CONTEXT)).toMatchObject({ p50_interval_ms: 50, p95_interval_ms: 95, p99_interval_ms: 99 });
    expect(createPanWindow().summarize(CONTEXT)).toMatchObject({ p50_interval_ms: 0, p95_interval_ms: 0, p99_interval_ms: 0 });
  });

  it('closes a gesture whose end never arrives once the camera has been still', () => {
    const window = createPanWindow();
    window.begin(START, 0);
    for (let at = 0; at <= 160; at += 16) { window.move(at); window.frame(at); }
    for (let at = 176; at <= 60_000 && window.isOpen(); at += 16) window.frame(at);
    expect(window.isOpen()).toBe(false);
    expect(window.summarize(CONTEXT)).toMatchObject({ gestures: 1, frames: 12, pan_intervals: 11, max_interval_ms: 16 });
  });

  it('keeps a drag the person holds still before and during it', () => {
    const window = createPanWindow();
    const drag = window.begin({ ...START, kind: 'drag' }, 0);
    for (let at = 0; at < 1_200; at += 16) window.frame(at);
    for (let at = 1_200; at <= 1_700; at += 16) { window.move(at); window.frame(at); }
    for (let at = 1_716; at < 3_200; at += 16) window.frame(at);
    for (let at = 3_200; at <= 3_700; at += 16) { window.move(at); window.frame(at); }
    window.end(drag);
    expect(window.summarize(CONTEXT)).toMatchObject({ gestures: 1, drag_gestures: 1, gesture_ms: 3_696 });
  });

  it('counts every frame of a drag held still, once a move confirms them', () => {
    const window = createPanWindow();
    const drag = window.begin({ ...START, kind: 'drag' }, 0);
    for (let at = 0; at <= 500; at += 10) window.frame(at);
    for (let at = 520; at <= 600; at += 10) { window.move(at); window.frame(at); }
    window.end(drag);
    expect(window.summarize(CONTEXT)).toMatchObject({
      drag_gestures: 1, frames: 60, pan_intervals: 59, lt_20: 58, from_20_to_33: 1,
      max_interval_ms: 20, p50_interval_ms: 10, gesture_ms: 600,
    });
  });

  it('keeps nothing from a gesture that never moved, frames inside its tail included', () => {
    const window = createPanWindow();
    const owner = window.begin(START, 0);
    window.frame(10);
    window.end(owner);
    expect(window.hasGestures()).toBe(false);
    expect(window.summarize(CONTEXT)).toMatchObject({ gestures: 0, frames: 0, pan_intervals: 0, max_interval_ms: 0 });
  });

  it('leaves a gesture open when an end arrives for an owner that is not its own', () => {
    const window = createPanWindow();
    const gesture = window.begin(START, 0);
    window.move(16);
    window.frame(16);
    window.end({ id: -1 });
    expect(window.isOpen()).toBe(true);
    window.end(gesture);
    window.end(gesture);
    expect(window.summarize(CONTEXT)).toMatchObject({ gestures: 1, frames: 1 });
  });

  it('summarizes a window holding more frame intervals than a call can take as arguments', () => {
    const window = createPanWindow();
    window.begin(START, 0);
    for (let at = 0; at <= 1_200_000; at += 1) { window.move(at); window.frame(at); }
    window.end();
    expect(window.summarize(CONTEXT)).toMatchObject({ pan_intervals: 1_200_000, max_interval_ms: 1 });
  });

  it('ignores frames and moves outside a gesture and tolerates duplicate end', () => {
    const window = createPanWindow();
    window.frame(0);
    window.move(1);
    window.end();
    expect(window.isOpen()).toBe(false);
    expect(window.hasGestures()).toBe(false);
    expect(window.summarize(CONTEXT)).toMatchObject({ pan_intervals: 0, zoom_intervals: 0, zoom_p95_interval_ms: 0 });
  });

  it('counts modifier-wheel zoom as zoom without counting it as a pinch', () => {
    const window = pan([0, 16, 32, 48], 48);
    window.begin({ ...START, kind: 'wheel-zoom' }, 100);
    for (const at of [100, 133, 166, 199]) { window.move(at); window.frame(at); }
    window.end();
    expect(window.summarize(CONTEXT)).toMatchObject({
      gestures: 2, wheel_gestures: 2, pinch_gestures: 0, zoom_gestures: 1,
      pan_intervals: 3, pan_p95_interval_ms: 16, zoom_intervals: 3, zoom_p95_interval_ms: 33,
    });
  });
  it('keeps the whole pinch when React Flow starts it again on every tick', () => {
    const window = createPanWindow();
    window.begin({ ...START, kind: 'pinch' }, 0);
    for (const at of [16, 32, 48, 64]) {
      window.begin({ ...START, kind: 'pinch' }, at);
      window.move(at);
      window.frame(at);
    }
    window.end();
    expect(window.summarize(CONTEXT)).toMatchObject({ pinch_gestures: 1, gesture_ms: 64, frames: 4, lt_20: 3 });
  });
  it('reads no dropped frames when every frame arrives on the display interval', () => {
    const times = Array.from({ length: 31 }, (_, i) => i * 10);
    expect(pan(times, 300).summarize(CONTEXT)).toMatchObject({ frames: 31, dropped_pct: 0, refresh_hz: 100, lt_20: 30 });
  });

  it('counts the frames a stall swallowed as dropped', () => {
    const times = [...Array.from({ length: 16 }, (_, i) => i * 10), 250, 260, 270, 280, 290, 300];
    const summary = pan(times, 300).summarize(CONTEXT);
    expect(summary.dropped_pct).toBe(27);
    expect(summary).toMatchObject({ gte_100: 1, max_interval_ms: 100 });
  });

  it('measures a window janked throughout against the display, not against its own slow frames', () => {
    const times = Array.from({ length: 11 }, (_, i) => i * 45);
    expect(pan(times, 450).summarize(CONTEXT)).toMatchObject({ refresh_hz: 60, dropped_pct: 59 });
    expect(pan(times, 450).summarize({ ...CONTEXT, bestFrameMs: 1000 / 120 })).toMatchObject({ refresh_hz: 120, dropped_pct: 80 });
  });

  it('leaves out the frames after the last move, while a wheel gesture waits to end', () => {
    const times = Array.from({ length: 50 }, (_, i) => i * 10);
    expect(pan(times, 200).summarize(CONTEXT)).toMatchObject({ frames: 23, gesture_ms: 200 });
  });

  it('charges a long frame to the window only when it overlaps a gesture', () => {
    const window = pan([0, 10, 20], 20);
    window.noteLongFrame(longFrame({ startTime: 5, duration: 80, blockingDuration: 30 }));
    window.noteLongFrame(longFrame({ startTime: 500, duration: 80, blockingDuration: 30 }));
    expect(window.summarize(CONTEXT)).toMatchObject({ loaf_count: 1, loaf_blocking_ms: 30 });
  });

  it('charges a long frame only to a gesture whose span the window still keeps', () => {
    const window = createPanWindow();
    for (let gesture = 0; gesture <= 300; gesture += 1) {
      window.begin(START, gesture * 1_000);
      window.move(gesture * 1_000 + 10);
      window.end();
    }
    window.noteLongFrame(longFrame({ startTime: 2, duration: 5, blockingDuration: 3 }));
    window.noteLongFrame(longFrame({ startTime: 300_002, duration: 5, blockingDuration: 7 }));
    expect(window.summarize(CONTEXT)).toMatchObject({ gestures: 301, loaf_count: 1, loaf_blocking_ms: 7 });
  });

  it('reports what a window that kept every frame time reported', () => {
    const random = seeded(17);
    let charged = 0;
    for (let stream = 0; stream < 200; stream += 1) {
      const ops = gestureStream(random, false);
      const window = createPanWindow();
      const reference = retaining();
      drive(window, ops);
      drive(reference, ops);
      const summary = window.summarize(CONTEXT);
      expect(summary).toEqual(reference.summarize(CONTEXT));
      charged += summary.loaf_count;
    }
    /** The long-frame fields agree trivially at zero, so the streams have to reach them (ONL-3773). */
    expect(charged).toBeGreaterThan(0);
  });

  it('holds every field but the two the tenth percentile feeds when frame times fall off its grid', () => {
    const random = seeded(19);
    for (let stream = 0; stream < 100; stream += 1) {
      const ops = gestureStream(random, true);
      const window = createPanWindow();
      const reference = retaining();
      drive(window, ops);
      drive(reference, ops);
      const { refresh_hz: _hz, dropped_pct: _dropped, ...held } = window.summarize(CONTEXT);
      const { refresh_hz: _referenceHz, dropped_pct: _referenceDropped, ...expected } = reference.summarize(CONTEXT);
      expect(held).toEqual(expected);
    }
  });

  it('reports a stall past the histogram ceiling as the stall it saw', () => {
    const ops: Op[] = [{ do: 'begin', start: START, at: 0 }];
    for (let at = 0; at <= 320; at += 8) ops.push({ do: 'move', at }, { do: 'frame', at });
    ops.push({ do: 'move', at: 9_320.5 }, { do: 'frame', at: 9_320.5 }, { do: 'end' });
    const window = createPanWindow();
    const reference = retaining();
    drive(window, ops);
    drive(reference, ops);
    expect(window.summarize(CONTEXT)).toEqual(reference.summarize(CONTEXT));
    expect(window.summarize(CONTEXT)).toMatchObject({ max_interval_ms: 9_001, p99_interval_ms: 9_001, gte_100: 1 });
  });

  it('summarizes a gesture of a million frames the way it summarizes a short one', () => {
    const summaryOf = (steps: number): CanvasPanSummary => {
      const window = createPanWindow();
      window.begin(START, 0);
      for (let step = 1; step <= steps; step += 1) {
        window.move(step * 8);
        window.frame(step * 8);
      }
      window.end();
      return window.summarize({ ...CONTEXT, windowMs: steps * 8 });
    };
    const short = summaryOf(1_000);
    const long = summaryOf(1_000_000);
    expect(long).toMatchObject({
      frames: 1_000_000,
      pan_intervals: 999_999,
      p50_interval_ms: short.p50_interval_ms,
      p99_interval_ms: short.p99_interval_ms,
      max_interval_ms: short.max_interval_ms,
      refresh_hz: short.refresh_hz,
      dropped_pct: short.dropped_pct,
    });
  });

  it('tells a pinch from a scroll and a drag, and ignores a move nobody made', () => {
    expect(panKindOf({ type: 'wheel', ctrlKey: true })).toBe('pinch');
    expect(panKindOf({ type: 'wheel' })).toBe('wheel');
    expect(panKindOf({ type: 'wheel' }, true)).toBe('wheel-zoom');
    expect(panKindOf({ type: 'wheel', ctrlKey: true }, true)).toBe('pinch');
    expect(panKindOf({ type: 'mousedown' })).toBe('drag');
    expect(panKindOf(null)).toBeUndefined();
  });
});

describe('frames in view', () => {
  it('counts a frame that reaches into the view, and not one beside it', () => {
    const view = { x: 0, y: 0, width: 100, height: 100 };
    const frames = [
      { position: { x: 90, y: 90 }, measured: { width: 50, height: 50 } },
      { position: { x: 150, y: 0 }, width: 50, height: 50 },
    ];
    expect(framesVisible(frames, view)).toBe(1);
  });
});
