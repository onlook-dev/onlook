import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import type { VisualReviewCaptureFacts, VisualReviewOutcome } from '@studio/events';
import { workspaceHash } from '../lib/canonical-path.js';
import { comparePngs } from './compare.js';
import { CompareClient } from './compare-client.js';
import { clearVisualReview, resetVisualReviewStoreForTesting, visualReviewStateOf } from './store.js';
import { createVisualReviewActions, incompatibleOf, warningsOf, type VisualReviewDeps } from './actions.js';
import { resetFlightsForTesting } from './flights.js';

const savedStateRoot = process.env['STUDIO_STATE_ROOT'];
let root: string;
let cwd: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'visual-review-actions-'));
  process.env['STUDIO_STATE_ROOT'] = root;
  cwd = join(root, 'project');
  resetFlightsForTesting();
  resetVisualReviewStoreForTesting();
});

afterEach(() => {
  resetFlightsForTesting();
  resetVisualReviewStoreForTesting();
  if (savedStateRoot === undefined) delete process.env['STUDIO_STATE_ROOT'];
  else process.env['STUDIO_STATE_ROOT'] = savedStateRoot;
  rmSync(root, { recursive: true, force: true });
});

function png(size = 12, shade = 200): Uint8Array {
  const image = new PNG({ width: size, height: size });
  for (let index = 0; index < size * size; index += 1) {
    image.data[index * 4] = shade;
    image.data[index * 4 + 1] = shade;
    image.data[index * 4 + 2] = shade;
    image.data[index * 4 + 3] = 255;
  }
  return new Uint8Array(PNG.sync.write(image));
}

function facts(overrides: Partial<VisualReviewCaptureFacts> = {}): VisualReviewCaptureFacts {
  return {
    frameId: 'frame-1',
    frameName: 'Home',
    url: 'http://localhost:3000/',
    title: 'Home',
    viewport: { width: 12, height: 12, devicePixelRatio: 1 },
    scroll: { x: 0, y: 0 },
    image: { width: 12, height: 12 },
    capturedAt: '2026-12-10T10:00:00.000Z',
    source: 'live-page',
    fonts: 'loaded',
    runningAnimations: 0,
    layout: { viewportWidth: 12, viewportHeight: 12, documentWidth: 12, documentHeight: 12, horizontalOverflow: 0, elementsPastViewport: 0, clippedElements: 0, scrollableElements: 0, clippedText: 0, inspectedElements: 0, complete: true },
    ...overrides,
  };
}

type CaptureAnswer = Awaited<ReturnType<VisualReviewDeps['capture']>>;

type CompareAnswer = Awaited<ReturnType<VisualReviewDeps['compare']>>;

function harness(options: { capture?: () => Promise<CaptureAnswer>; frameAnswers?: readonly ('ok' | 'gone')[] } = {}) {
  const calls = { capture: 0, compare: 0, frameNamed: 0 };
  let nextCapture: () => Promise<CaptureAnswer> = options.capture
    ?? (() => Promise.resolve({ ok: true, evidence: { png: png(), facts: facts(), warnings: [] } }));
  let nextCompare: (baseline: Uint8Array, current: Uint8Array, signal: AbortSignal) => Promise<CompareAnswer> = (baseline, current) => {
    const outcome = comparePngs(baseline, current);
    return Promise.resolve(outcome.ok
      ? { ok: true, diffPng: outcome.diffPng, metrics: outcome.metrics }
      : { ok: false, reason: outcome.reason });
  };
  const deps: VisualReviewDeps = {
    frameNamed: (project, frameId) => {
      const answer = options.frameAnswers?.[calls.frameNamed] ?? 'ok';
      calls.frameNamed += 1;
      return Promise.resolve(
        project === cwd && frameId === 'frame-1' && answer === 'ok' ? { ok: true, name: 'Home' } : { ok: false, reason: 'frame-not-in-project' as const },
      );
    },
    capture: (_cwd, _frameId, _name, signal) => {
      calls.capture += 1;
      if (signal.aborted) return Promise.resolve({ ok: false, reason: 'cancelled' });
      return nextCapture();
    },
    compare: (baseline, current, signal) => {
      calls.compare += 1;
      if (signal.aborted) return Promise.resolve({ ok: false, reason: 'cancelled' });
      return nextCompare(baseline, current, signal);
    },
  };
  return {
    actions: createVisualReviewActions(deps),
    calls,
    setCapture: (next: () => Promise<CaptureAnswer>) => { nextCapture = next; },
    setCompare: (next: (baseline: Uint8Array, current: Uint8Array, signal: AbortSignal) => Promise<CompareAnswer>) => { nextCompare = next; },
  };
}

function state(outcome: VisualReviewOutcome) {
  if (!outcome.ok) throw new Error(`expected success, got ${outcome.reason}`);
  return outcome.state;
}

describe('Visual Review actions', () => {
  it('captures a baseline and keeps it readable', async () => {
    const { actions } = harness();
    const outcome = await actions.captureBaseline(cwd, { frameId: 'frame-1' });
    expect(state(outcome).baseline?.facts.url).toBe('http://localhost:3000/');
    expect(actions.imageOf(cwd, 'frame-1', 'baseline')).not.toBeNull();
  });

  it('refuses to replace a baseline by accident and replaces it when asked', async () => {
    const { actions } = harness();
    await actions.captureBaseline(cwd, { frameId: 'frame-1' });
    const refused = await actions.captureBaseline(cwd, { frameId: 'frame-1' });
    expect(refused).toEqual({ ok: false, reason: 'baseline-exists' });
    const replaced = await actions.captureBaseline(cwd, { frameId: 'frame-1', replace: true });
    expect(state(replaced).baseline).not.toBeNull();
  });

  it('refuses a Frame that is not in this Project', async () => {
    const { actions } = harness();
    expect(await actions.captureBaseline(cwd, { frameId: 'other' })).toEqual({ ok: false, reason: 'frame-not-in-project' });
    expect(await actions.compareFrame(cwd, 'other')).toEqual({ ok: false, reason: 'frame-not-in-project' });
  });

  it('compares an identical capture to no change', async () => {
    const { actions } = harness();
    await actions.captureBaseline(cwd, { frameId: 'frame-1' });
    const outcome = await actions.compareFrame(cwd, 'frame-1');
    const latest = state(outcome).latest;
    expect(latest?.metrics?.changedPixels).toBe(0);
    expect(latest?.incompatible).toBeNull();
    expect(actions.imageOf(cwd, 'frame-1', 'current', latest?.id)).not.toBeNull();
    expect(actions.imageOf(cwd, 'frame-1', 'diff', latest?.id)).not.toBeNull();
  });

  it('compares a changed capture and stores the difference', async () => {
    const { actions, setCapture } = harness();
    await actions.captureBaseline(cwd, { frameId: 'frame-1' });
    setCapture(() => Promise.resolve({ ok: true, evidence: { png: png(12, 20), facts: facts(), warnings: [] } }));
    const latest = state(await actions.compareFrame(cwd, 'frame-1')).latest;
    expect(latest?.metrics?.changedPixels).toBeGreaterThan(0);
    expect(latest?.metrics?.regions.length).toBeGreaterThan(0);
  });

  it('has nothing to compare before a baseline exists', async () => {
    const { actions } = harness();
    expect(await actions.compareFrame(cwd, 'frame-1')).toEqual({ ok: false, reason: 'no-baseline' });
  });

  it('reports a navigation as incompatible and keeps both pictures', async () => {
    const { actions, setCapture } = harness();
    await actions.captureBaseline(cwd, { frameId: 'frame-1' });
    setCapture(() => Promise.resolve({ ok: true, evidence: { png: png(), facts: facts({ url: 'http://localhost:3000/other' }), warnings: [] } }));
    const latest = state(await actions.compareFrame(cwd, 'frame-1')).latest;
    expect(latest?.incompatible).toBe('url-changed');
    expect(latest?.metrics).toBeNull();
    expect(actions.imageOf(cwd, 'frame-1', 'current', latest?.id)).not.toBeNull();
    expect(actions.imageOf(cwd, 'frame-1', 'diff', latest?.id)).toBeNull();
  });

  it('reports a resized viewport as incompatible', async () => {
    const { actions, setCapture } = harness();
    await actions.captureBaseline(cwd, { frameId: 'frame-1' });
    setCapture(() => Promise.resolve({ ok: true, evidence: { png: png(), facts: facts({ viewport: { width: 14, height: 12, devicePixelRatio: 1 } }), warnings: [] } }));
    const latest = state(await actions.compareFrame(cwd, 'frame-1')).latest;
    expect(latest?.incompatible).toBe('viewport-changed');
  });

  it('reports a different image size as incompatible rather than resizing', async () => {
    const { actions, setCapture } = harness();
    await actions.captureBaseline(cwd, { frameId: 'frame-1' });
    setCapture(() => Promise.resolve({ ok: true, evidence: { png: png(13), facts: facts({ image: { width: 13, height: 13 } }), warnings: [] } }));
    const latest = state(await actions.compareFrame(cwd, 'frame-1')).latest;
    expect(latest?.incompatible).toBe('size-mismatch');
    expect(latest?.metrics).toBeNull();
  });

  it('carries a capture refusal with the problem a person can act on', async () => {
    const { actions, setCapture } = harness();
    setCapture(() => Promise.resolve({ ok: false, reason: 'capture-failed', problem: 'not-visible' }));
    expect(await actions.captureBaseline(cwd, { frameId: 'frame-1' })).toEqual({ ok: false, reason: 'capture-failed', problem: 'not-visible' });
  });

  it('answers a cancelled capture as cancelled', async () => {
    const { actions, setCapture } = harness();
    setCapture(() => Promise.resolve({ ok: false, reason: 'cancelled' }));
    expect(await actions.captureBaseline(cwd, { frameId: 'frame-1' })).toEqual({ ok: false, reason: 'cancelled' });
  });

  it('refuses a second capture of the same Frame while one runs', async () => {
    let release!: (answer: CaptureAnswer) => void;
    const held = new Promise<CaptureAnswer>((resolve) => { release = resolve; });
    const { actions } = harness({ capture: () => held });
    const first = actions.captureBaseline(cwd, { frameId: 'frame-1' });
    expect(await actions.captureBaseline(cwd, { frameId: 'frame-1' })).toEqual({ ok: false, reason: 'busy' });
    release({ ok: true, evidence: { png: png(), facts: facts(), warnings: [] } });
    expect(state(await first).baseline).not.toBeNull();
    // The flight is over: the next capture is accepted.
    expect(state(await actions.captureBaseline(cwd, { frameId: 'frame-1', replace: true })).baseline).not.toBeNull();
  });

  it('cancels a running capture', async () => {
    let release!: (answer: CaptureAnswer) => void;
    const held = new Promise<CaptureAnswer>((resolve) => { release = resolve; });
    const { actions } = harness({ capture: () => held });
    const first = actions.captureBaseline(cwd, { frameId: 'frame-1' });
    actions.cancel(cwd, 'frame-1');
    release({ ok: false, reason: 'cancelled' });
    expect(await first).toEqual({ ok: false, reason: 'cancelled' });
  });

  it('will not delete a baseline under a running capture', async () => {
    let release!: (answer: CaptureAnswer) => void;
    const { actions, setCapture } = harness();
    await actions.captureBaseline(cwd, { frameId: 'frame-1' });
    setCapture(() => new Promise<CaptureAnswer>((resolve) => { release = resolve; }));
    const replacing = actions.captureBaseline(cwd, { frameId: 'frame-1', replace: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(actions.deleteBaseline(cwd, 'frame-1')).toEqual({ ok: false, reason: 'busy' });
    release({ ok: true, evidence: { png: png(), facts: facts(), warnings: [] } });
    await replacing;
    expect(actions.deleteBaseline(cwd, 'frame-1').ok).toBe(true);
    expect(actions.deleteBaseline(cwd, 'frame-1')).toEqual({ ok: false, reason: 'no-baseline' });
  });

  it('reports unreadable evidence when the baseline picture is gone', async () => {
    const { actions } = harness();
    await actions.captureBaseline(cwd, { frameId: 'frame-1' });
    const projectRoot = join(root, 'visual-review', workspaceHash(cwd));
    const frameDir = readdirSync(projectRoot, { withFileTypes: true }).find((entry) => entry.isDirectory())?.name ?? '';
    for (const name of readdirSync(join(projectRoot, frameDir))) rmSync(join(projectRoot, frameDir, name));
    expect(await actions.compareFrame(cwd, 'frame-1')).toEqual({ ok: false, reason: 'unreadable-evidence' });
  });

  it('keeps each Project\'s evidence its own and survives a restart', async () => {
    const other = join(root, 'other-project');
    const { actions } = harness();
    await actions.captureBaseline(cwd, { frameId: 'frame-1' });
    expect(actions.stateOf(other, 'frame-1')).toEqual({ ok: true, state: { frameId: 'frame-1', baseline: null, latest: null, busy: false } });
    const restarted = harness().actions;
    const restored = restarted.stateOf(cwd, 'frame-1');
    expect(restored.ok && restored.state.baseline !== null).toBe(true);
    expect(restarted.imageOf(cwd, 'frame-1', 'baseline')).not.toBeNull();
  });

  it('refuses an image request for a kind or Frame it does not hold', async () => {
    const { actions } = harness();
    await actions.captureBaseline(cwd, { frameId: 'frame-1' });
    expect(actions.imageOf(cwd, 'frame-1', 'nonsense')).toBeNull();
    expect(actions.imageOf(cwd, 'frame-2', 'baseline')).toBeNull();
    expect(actions.imageOf(cwd, 'frame-1', 'diff')).toBeNull();
  });
});

describe('comparison conditions', () => {
  it('names a URL change before a viewport change', () => {
    const base = facts();
    expect(incompatibleOf(base, facts({ url: 'http://localhost:3000/x', viewport: { width: 1, height: 1, devicePixelRatio: 1 } }))).toBe('url-changed');
    expect(incompatibleOf(base, facts({ viewport: { width: 1, height: 1, devicePixelRatio: 1 } }))).toBe('viewport-changed');
    expect(incompatibleOf(base, facts())).toBeNull();
  });

  it('warns about a fresh baseline, a scroll change and capture conditions', () => {
    expect(warningsOf(facts({ source: 'fresh-page' }), facts(), [])).toContain('baseline-fresh-page');
    expect(warningsOf(facts(), facts({ scroll: { x: 0, y: 40 } }), [])).toContain('scroll-differs');
    expect(warningsOf(facts(), facts(), ['fonts-loading', 'animations-running'])).toEqual(['fonts-loading', 'animations-running']);
  });
});


describe('a capture that becomes obsolete', () => {
  const metrics = { totalPixels: 144, changedPixels: 1, percentChanged: 0.69, antialiasedPixels: 0, regions: [], regionsTruncated: false };

  it('publishes nothing when the Frame is removed while the worker compares', async () => {
    const { actions } = harness({ frameAnswers: ['ok', 'ok', 'ok', 'gone'] });
    await actions.captureBaseline(cwd, { frameId: 'frame-1' });
    expect(await actions.compareFrame(cwd, 'frame-1')).toEqual({ ok: false, reason: 'frame-not-in-project' });
    expect(visualReviewStateOf(cwd, 'frame-1').latest).toBeNull();
  });

  it('publishes nothing when the Project is removed while the worker compares', async () => {
    const { actions, setCompare } = harness();
    await actions.captureBaseline(cwd, { frameId: 'frame-1' });
    setCompare(() => {
      clearVisualReview(cwd);
      return Promise.resolve({ ok: true, diffPng: png(), metrics });
    });
    expect(await actions.compareFrame(cwd, 'frame-1')).toEqual({ ok: false, reason: 'project-closed' });
  });

  it('publishes nothing when the comparison is cancelled before its answer is committed', async () => {
    const { actions, setCompare } = harness();
    await actions.captureBaseline(cwd, { frameId: 'frame-1' });
    let release!: (answer: CompareAnswer) => void;
    setCompare(() => new Promise((resolve) => { release = resolve; }));
    const running = actions.compareFrame(cwd, 'frame-1');
    await new Promise((resolve) => setTimeout(resolve, 0));
    actions.cancel(cwd, 'frame-1');
    // The worker still finishes; its answer arrives after the cancellation.
    release({ ok: true, diffPng: png(), metrics });
    expect(await running).toEqual({ ok: false, reason: 'cancelled' });
    expect(visualReviewStateOf(cwd, 'frame-1').latest).toBeNull();
  });

  it('cancels a real worker comparison and publishes nothing', async () => {
    const made = new CompareClient(new URL('./compare-worker.ts', import.meta.url));
    try {
      const { actions, setCompare } = harness({
        capture: () => Promise.resolve({ ok: true, evidence: { png: png(900), facts: facts({ image: { width: 900, height: 900 } }), warnings: [] } }),
      });
      setCompare((baseline, current, signal) => made.compare(baseline, current, signal));
      await actions.captureBaseline(cwd, { frameId: 'frame-1' });
      const running = actions.compareFrame(cwd, 'frame-1');
      await new Promise((resolve) => setTimeout(resolve, 0));
      actions.cancel(cwd, 'frame-1');
      expect(await running).toEqual({ ok: false, reason: 'cancelled' });
      expect(visualReviewStateOf(cwd, 'frame-1').latest).toBeNull();
    } finally {
      made.close();
    }
  });

  it('refuses to publish a baseline for a Project removed during its capture', async () => {
    const { actions } = harness({
      capture: () => {
        clearVisualReview(cwd);
        return Promise.resolve({ ok: true, evidence: { png: png(), facts: facts(), warnings: [] } });
      },
    });
    expect(await actions.captureBaseline(cwd, { frameId: 'frame-1' })).toEqual({ ok: false, reason: 'project-closed' });
  });
});
