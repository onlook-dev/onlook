import { afterEach, describe, expect, it, mock } from 'bun:test';
import { startTipsShimmer, tipsLapKeyframes } from './shimmer.js';

const restores: (() => void)[] = [];

afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
});

function replaceGlobal(name: string, value: unknown): void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  restores.push(() => {
    if (previous) Object.defineProperty(globalThis, name, previous);
    else Reflect.deleteProperty(globalThis, name);
  });
}

function pose(frame: Keyframe) {
  const numbers = Array.from(String(frame.transform).matchAll(/-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/g), (match) => Number(match[0]));
  expect(numbers).toHaveLength(6);
  const [x = 0, y = 0, angle = 0, radius = 0, radialY = 0, counterAngle = 0] = numbers;
  expect(radialY).toBe(0);
  expect(angle + counterAngle).toBeCloseTo(0, 10);
  return { x: x + 22, y: y + 22, angle: angle * Math.PI / 180, radius };
}

function positionAt(frames: Keyframe[], offset: number) {
  for (let index = 0; index < frames.length - 1; index += 1) {
    const start = frames[index];
    const end = frames[index + 1];
    if (!start || !end || Number(end.offset) <= Number(start.offset)) continue;
    if (offset < Number(start.offset) || offset > Number(end.offset)) continue;
    const fraction = (offset - Number(start.offset)) / (Number(end.offset) - Number(start.offset));
    const from = pose(start);
    const to = pose(end);
    const angle = from.angle + fraction * (to.angle - from.angle);
    return {
      x: from.x + fraction * (to.x - from.x) + from.radius * Math.cos(angle),
      y: from.y + fraction * (to.y - from.y) + from.radius * Math.sin(angle),
    };
  }
  throw new Error('Missing shimmer interval');
}

function originalDistance(offset: number): number {
  const stops = [[0, 0], [0.04, 0.13], [0.08, 0.28], [0.20, 0.72], [0.24, 0.87], [0.28, 1], [1, 1]] as const;
  for (let index = 0; index < stops.length - 1; index += 1) {
    const start = stops[index];
    const end = stops[index + 1];
    if (!start || !end || offset < start[0] || offset > end[0]) continue;
    return start[1] + (offset - start[0]) / (end[0] - start[0]) * (end[1] - start[1]);
  }
  throw new Error('Missing original interval');
}

describe('Tips lap keyframes', () => {
  for (const [width, height] of [[132, 38], [94.25, 35.5], [38, 38], [30, 90]]) {
    if (width === undefined || height === undefined) continue;
    it(`keeps both lights on the rounded ${width} by ${height} border at the original speed`, () => {
      const radius = Math.min(width, height) / 2;
      const perimeter = 2 * (width + height - 4 * radius) + 2 * Math.PI * radius;
      for (const from of [0, 0.5] as const) {
        const frames = tipsLapKeyframes(width, height, from);
        for (let index = 0; index < frames.length - 1; index += 1) {
          const start = frames[index];
          const end = frames[index + 1];
          if (!start || !end || Number(start.offset) === Number(end.offset)) continue;
          const first = pose(start);
          const last = pose(end);
          const translation = Math.hypot(last.x - first.x, last.y - first.y);
          const arc = radius * Math.abs(last.angle - first.angle);
          expect(Math.min(translation, arc)).toBeCloseTo(0, 8);
          expect(translation + arc).toBeCloseTo(
            perimeter * (originalDistance(Number(end.offset)) - originalDistance(Number(start.offset))),
            8,
          );
          const point = positionAt(frames, Number(start.offset) + 0.37 * (Number(end.offset) - Number(start.offset)));
          const cornerX = Math.max(Math.abs(point.x - width / 2) - (width / 2 - radius), 0);
          const cornerY = Math.max(Math.abs(point.y - height / 2) - (height / 2 - radius), 0);
          expect(Math.hypot(cornerX, cornerY)).toBeCloseTo(radius, 8);
        }
      }
    });
  }

  it('retains the opacity stops, top-edge origin, opposite phase and invisible rest', () => {
    const first = tipsLapKeyframes(132, 38, 0);
    const second = tipsLapKeyframes(132, 38, 0.5);
    for (const [offset, opacity] of [[0, 0], [0.04, 0.55], [0.08, 1], [0.20, 1], [0.24, 0.55], [0.28, 0], [1, 0]]) {
      expect(first.find((frame) => frame.offset === offset)?.opacity).toBe(opacity);
      expect(second.find((frame) => frame.offset === offset)?.opacity).toBe(opacity);
    }
    const origin = positionAt(first, 0);
    expect(origin.x).toBeCloseTo(19, 8);
    expect(origin.y).toBeCloseTo(0, 8);
    for (const offset of [0, 0.02, 0.06, 0.14, 0.22, 0.26, 0.5, 1]) {
      const leading = positionAt(first, offset);
      const opposite = positionAt(second, offset);
      expect(leading.x + opposite.x).toBeCloseTo(132, 8);
      expect(leading.y + opposite.y).toBeCloseTo(38, 8);
    }
    expect(positionAt(first, 0.6)).toEqual(positionAt(first, 1));
    for (const frame of [...first, ...second]) {
      expect(Object.keys(frame).sort()).toEqual(['offset', 'opacity', 'transform']);
    }
  });

  it('does not construct a path for a hidden or invalid box', () => {
    for (const [width, height] of [[0, 38], [132, 0], [-1, 38], [NaN, 38], [132, Infinity]]) {
      if (width === undefined || height === undefined) continue;
      expect(tipsLapKeyframes(width, height, 0)).toEqual([]);
    }
  });
});

function shimmerEnvironment(initiallyReduced = false) {
  let onResize = (_entries: ResizeObserverEntry[]): void => {};
  let onVisibility = (): void => {};
  let onReducedMotion = (): void => {};
  let visibility = 'running';
  const observeResize = mock(() => {});
  const disconnectResize = mock(() => {});
  const observeVisibility = mock(() => {});
  const disconnectVisibility = mock(() => {});
  const media = {
    matches: initiallyReduced,
    addEventListener: mock((_type: string, listener: () => void) => {
      onReducedMotion = listener;
    }),
    removeEventListener: mock((_type: string, _listener: () => void) => {}),
  };
  const created: {
    frames: Keyframe[];
    options: KeyframeAnimationOptions;
    animation: { currentTime: number | null; cancel: () => void; pause: () => void; play: () => void };
  }[] = [];
  const element = () => ({
    animate: mock((frames: Keyframe[], options: KeyframeAnimationOptions) => {
      const animation = { currentTime: 0 as number | null, cancel: mock(() => {}), pause: mock(() => {}), play: mock(() => {}) };
      created.push({ frames, options, animation });
      return animation as unknown as Animation;
    }),
  });
  const lights = [element(), element()];
  const boundingRect = mock(() => ({ width: 141.375, height: 53.25 }));
  const ring = {
    querySelectorAll: () => lights,
    getBoundingClientRect: boundingRect,
    offsetWidth: 94,
    offsetHeight: 36,
  } as unknown as HTMLElement;
  const bloom = element() as unknown as HTMLElement;
  replaceGlobal('ResizeObserver', class {
    constructor(listener: typeof onResize) {
      onResize = listener;
    }
    observe = observeResize;
    disconnect = disconnectResize;
  });
  replaceGlobal('MutationObserver', class {
    constructor(listener: typeof onVisibility) {
      onVisibility = listener;
    }
    observe = observeVisibility;
    disconnect = disconnectVisibility;
  });
  replaceGlobal('matchMedia', () => media);
  replaceGlobal('getComputedStyle', () => ({ getPropertyValue: () => visibility }));
  return {
    ring,
    bloom,
    boundingRect,
    created,
    media,
    observeResize,
    disconnectResize,
    observeVisibility,
    disconnectVisibility,
    resize(width: number, height: number): void {
      onResize([{
        target: ring,
        borderBoxSize: [{ inlineSize: width, blockSize: height }],
        contentRect: { width: Math.max(0, width - 3), height: Math.max(0, height - 3) },
      } as unknown as ResizeObserverEntry]);
    },
    visibility(value: 'running' | 'paused'): void {
      visibility = value;
      onVisibility();
    },
    reduced(value: boolean): void {
      media.matches = value;
      onReducedMotion();
    },
  };
}

describe('Tips shimmer lifetime', () => {
  it('starts only after measuring, with synchronized original lap and bloom timing', () => {
    const environment = shimmerEnvironment();
    const stop = startTipsShimmer(environment.ring, environment.bloom);
    expect(environment.created).toHaveLength(0);
    expect(environment.observeResize).toHaveBeenCalledWith(environment.ring, { box: 'border-box' });
    expect(environment.observeVisibility).toHaveBeenCalledWith(environment.ring, { attributes: true, attributeFilter: ['style'] });
    environment.resize(132, 38);
    expect(environment.created).toHaveLength(3);
    for (const entry of environment.created) {
      expect(entry.options).toEqual({ duration: 9_000, delay: 1_600, iterations: Infinity, easing: 'linear' });
      expect(entry.animation.currentTime).toBe(0);
    }
    expect(environment.created[2]?.frames).toEqual([
      { offset: 0, opacity: 0, easing: 'ease-in-out' },
      { offset: 0.14, opacity: 1, easing: 'ease-in-out' },
      { offset: 0.30, opacity: 0, easing: 'ease-in-out' },
      { offset: 1, opacity: 0 },
    ]);
    stop();
  });

  it('cancels replaced animations on resize without restarting their elapsed time', () => {
    const environment = shimmerEnvironment();
    const stop = startTipsShimmer(environment.ring, environment.bloom);
    environment.resize(132, 38);
    environment.visibility('paused');
    const previous = [...environment.created];
    for (const entry of previous) entry.animation.currentTime = 4_200;
    environment.resize(132, 38);
    expect(environment.created).toHaveLength(3);
    environment.resize(176.5, 38);
    expect(environment.created).toHaveLength(6);
    for (const entry of previous) expect(entry.animation.cancel).toHaveBeenCalledTimes(1);
    for (const entry of environment.created.slice(3)) {
      expect(entry.animation.currentTime).toBe(4_200);
      expect(entry.animation.pause).toHaveBeenCalledTimes(1);
      expect(entry.animation.play).not.toHaveBeenCalled();
    }
    expect(environment.created[0]?.frames).not.toEqual(environment.created[3]?.frames);
    stop();
  });

  it('uses the fractional borderless padding box, not content size, rounded offsets or scaled bounds', () => {
    const environment = shimmerEnvironment();
    const stop = startTipsShimmer(environment.ring, environment.bloom);
    environment.resize(94.25, 35.5);
    expect(environment.created[0]?.frames).toEqual(tipsLapKeyframes(94.25, 35.5, 0));
    expect(environment.created[1]?.frames).toEqual(tipsLapKeyframes(94.25, 35.5, 0.5));
    expect(environment.boundingRect).not.toHaveBeenCalled();
    const origin = positionAt(environment.created[0]?.frames ?? [], 0);
    expect(origin.x).toBeCloseTo(17.75, 8);
    expect(origin.y).toBeCloseTo(0, 8);
    environment.resize(94.265625, 35.5);
    expect(environment.created).toHaveLength(6);
    expect(environment.created[3]?.frames).toEqual(tipsLapKeyframes(94.265625, 35.5, 0));
    expect(environment.boundingRect).not.toHaveBeenCalled();
    stop();
  });

  it('pauses every animation from the shared hidden/offscreen state and resumes without rebuilding', () => {
    const environment = shimmerEnvironment();
    environment.visibility('paused');
    const stop = startTipsShimmer(environment.ring, environment.bloom);
    environment.resize(132, 38);
    environment.visibility('paused');
    for (const entry of environment.created) {
      expect(entry.animation.pause).toHaveBeenCalledTimes(1);
      expect(entry.animation.play).not.toHaveBeenCalled();
    }
    environment.visibility('running');
    environment.visibility('running');
    expect(environment.created).toHaveLength(3);
    for (const entry of environment.created) expect(entry.animation.play).toHaveBeenCalledTimes(1);
    stop();
  });

  it('stands down for reduced motion, including live preference changes', () => {
    const environment = shimmerEnvironment(true);
    const stop = startTipsShimmer(environment.ring, environment.bloom);
    environment.resize(132, 38);
    expect(environment.created).toHaveLength(0);
    environment.reduced(false);
    expect(environment.created).toHaveLength(3);
    environment.reduced(true);
    for (const entry of environment.created) expect(entry.animation.cancel).toHaveBeenCalledTimes(1);
    environment.reduced(false);
    expect(environment.created).toHaveLength(6);
    for (const entry of environment.created.slice(3)) expect(entry.animation.currentTime).toBe(0);
    stop();
  });

  it('waits through a zero-sized layout and starts when the border becomes measurable', () => {
    const environment = shimmerEnvironment();
    const stop = startTipsShimmer(environment.ring, environment.bloom);
    environment.resize(0, 0);
    expect(environment.created).toHaveLength(0);
    environment.resize(132, 38);
    expect(environment.created).toHaveLength(3);
    stop();
  });

  it('disconnects and cancels exactly once on removal, ignoring queued callbacks afterward', () => {
    const environment = shimmerEnvironment();
    const stop = startTipsShimmer(environment.ring, environment.bloom);
    environment.resize(132, 38);
    stop();
    stop();
    environment.resize(176, 38);
    environment.visibility('paused');
    environment.reduced(false);
    expect(environment.created).toHaveLength(3);
    expect(environment.disconnectResize).toHaveBeenCalledTimes(1);
    expect(environment.disconnectVisibility).toHaveBeenCalledTimes(1);
    expect(environment.media.removeEventListener).toHaveBeenCalledWith('change', expect.any(Function));
    for (const entry of environment.created) expect(entry.animation.cancel).toHaveBeenCalledTimes(1);
  });
});
