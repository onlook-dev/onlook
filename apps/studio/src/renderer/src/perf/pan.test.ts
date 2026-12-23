import { describe, expect, it } from 'bun:test';
import { longFrame } from './loaf.js';
import { createPanWindow, framesVisible, panKindOf, type GestureStart } from './pan.js';

const CONTEXT = { replayRecording: false, windowMs: 5000, instrumentMs: 1, bestFrameMs: Number.POSITIVE_INFINITY };
const START: GestureStart = { kind: 'wheel', agentBusy: false, framesOnPage: 4, framesVisible: 2 };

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
