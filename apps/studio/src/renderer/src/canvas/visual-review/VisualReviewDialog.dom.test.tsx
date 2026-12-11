import '../../testing/dom.js';
import { afterEach, beforeEach, expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { VisualReviewCaptureFacts, VisualReviewOutcome } from '@studio/events';
import { setLocale } from '@studio/i18n';
import { takeComplaints } from '../../testing/dom.js';
import { installBridge } from '../../testing/bridge.js';
import { VisualReviewDialog } from './VisualReviewDialog.js';
import { useVisualReview } from './state.js';

let root: Root | undefined;
let container: HTMLDivElement | undefined;

const facts = (overrides: Partial<VisualReviewCaptureFacts> = {}): VisualReviewCaptureFacts => ({
  frameId: 'frame-1',
  frameName: 'Home',
  url: 'http://localhost:3000/',
  title: 'Home',
  viewport: { width: 1440, height: 900, devicePixelRatio: 2 },
  scroll: { x: 0, y: 0 },
  image: { width: 2880, height: 1800 },
  capturedAt: '2026-12-10T10:00:00.000Z',
  source: 'live-page',
  fonts: 'loaded',
  runningAnimations: 0,
  layout: { viewportWidth: 1440, viewportHeight: 900, documentWidth: 1440, documentHeight: 900, horizontalOverflow: 0, elementsPastViewport: 0, clippedElements: 0, scrollableElements: 0, clippedText: 0, inspectedElements: 0, complete: true },
  ...overrides,
});

const baselineFacts = facts();
const currentFacts = facts({ capturedAt: '2026-12-10T10:05:00.000Z' });

const readyState = {
  frameId: 'frame-1',
  baseline: { id: 'baseline-1', facts: baselineFacts, savedAt: '2026-12-10T10:00:30.000Z' },
  latest: {
    id: 'comparison-1',
    baselineId: 'baseline-1',
    facts: currentFacts,
    baselineFacts,
    metrics: {
      totalPixels: 5_184_000,
      changedPixels: 12_345,
      percentChanged: 0.24,
      antialiasedPixels: 42,
      regions: [
        { x: 100, y: 100, width: 200, height: 80, changedPixels: 9000 },
        { x: 500, y: 400, width: 60, height: 60, changedPixels: 3345 },
      ],
      regionsTruncated: false,
    },
    warnings: ['animations-running' as const],
    incompatible: null,
    comparedAt: '2026-12-10T10:05:00.000Z',
  },
  busy: false,
};

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

beforeEach(() => {
  setLocale('en');
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  container?.remove();
  root = undefined;
  container = undefined;
  useVisualReview.setState({ frameId: null });
  takeComplaints();
  setLocale(undefined);
});

async function render(tree: React.ReactNode): Promise<HTMLDivElement> {
  if (root === undefined) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  await act(async () => { root!.render(tree); });
  return container!;
}

const body = (): Document => document;
const found = (testId: string): HTMLElement | null => body().querySelector(`[data-testid="${testId}"]`);

interface Calls {
  baseline: unknown[];
  compare: unknown[];
  deleted: unknown[];
  cancelled: unknown[];
}

function wire(initial: VisualReviewOutcome): Calls {
  const calls: Calls = { baseline: [], compare: [], deleted: [], cancelled: [] };
  let answer = initial;
  installBridge({
    visualReviewState: () => Promise.resolve(answer),
    visualReviewCaptureBaseline: (request) => {
      calls.baseline.push(request);
      answer = { ok: true, state: { ...readyState, latest: null } };
      return Promise.resolve(answer);
    },
    visualReviewCompare: (request) => {
      calls.compare.push(request);
      answer = { ok: true, state: readyState };
      return Promise.resolve(answer);
    },
    visualReviewDeleteBaseline: (request) => {
      calls.deleted.push(request);
      answer = { ok: true, state: { ...readyState, baseline: null, latest: null } };
      return Promise.resolve(answer);
    },
    visualReviewCancel: (request) => {
      calls.cancelled.push(request);
      return Promise.resolve();
    },
    visualReviewImage: () => Promise.resolve({ bytes: PNG_BYTES, mediaType: 'image/png' }),
  });
  return calls;
}

async function open(initial: VisualReviewOutcome): Promise<Calls> {
  const calls = wire(initial);
  useVisualReview.setState({ frameId: 'frame-1' });
  await render(<VisualReviewDialog />);
  await act(async () => { await Promise.resolve(); });
  return calls;
}

it('shows the Frame, its changed-pixel count and its changed regions', async () => {
  await open({ ok: true, state: readyState });
  expect(found('visual-review-frame-line')?.textContent).toContain('Home');
  expect(found('visual-review-frame-line')?.textContent).toContain('http://localhost:3000/');
  expect(found('visual-review-metrics')?.textContent).toContain('12,345');
  expect(found('visual-review-metrics')?.textContent).toContain('0.24');
  const regions = found('visual-review-regions')?.querySelectorAll('button') ?? [];
  expect(regions).toHaveLength(2);
  expect(regions[0]?.getAttribute('aria-pressed')).toBe('false');
});

it('names capture conditions instead of calling them defects', async () => {
  await open({ ok: true, state: readyState });
  expect(found('visual-review-warnings')?.textContent).toContain('Animations were running.');
  expect(found('visual-review-incompatible')).toBeNull();
});

it('switches between the comparison modes', async () => {
  await open({ ok: true, state: readyState });
  const difference = [...(found('visual-review-modes')?.querySelectorAll('button') ?? [])]
    .find((button) => button.textContent?.includes('Difference'));
  expect(difference).toBeDefined();
  await act(async () => { difference!.click(); });
  expect(found('visual-review-difference')).not.toBeNull();
  const wipe = [...(found('visual-review-modes')?.querySelectorAll('button') ?? [])]
    .find((button) => button.textContent?.includes('Wipe'));
  await act(async () => { wipe!.click(); });
  expect(found('visual-review-wipe')).not.toBeNull();
});

it('replaces a baseline only through the explicit confirmation', async () => {
  const calls = await open({ ok: true, state: readyState });
  const replace = found('visual-review-replace-baseline');
  expect(replace).not.toBeNull();
  await act(async () => { replace!.click(); });
  expect(calls.baseline).toHaveLength(0);
  expect(found('visual-review-replace-confirm')).not.toBeNull();
  await act(async () => { found('visual-review-replace-confirm-action')!.click(); });
  expect(calls.baseline).toEqual([{ frameId: 'frame-1', replace: true }]);
});

it('captures the current appearance from the compare action', async () => {
  const calls = await open({ ok: true, state: readyState });
  await act(async () => { found('visual-review-capture-current')!.click(); });
  expect(calls.compare).toEqual([{ frameId: 'frame-1' }]);
});

it('deletes a baseline only after the confirmation', async () => {
  const calls = await open({ ok: true, state: readyState });
  await act(async () => { found('visual-review-delete-baseline')!.click(); });
  expect(found('visual-review-delete-confirm')).not.toBeNull();
  expect(calls.deleted).toHaveLength(0);
  await act(async () => { found('visual-review-delete-confirm-action')!.click(); });
  expect(calls.deleted).toEqual([{ frameId: 'frame-1' }]);
});

it('starts from an empty Frame with one clear action', async () => {
  await open({ ok: true, state: { frameId: 'frame-1', baseline: null, latest: null, busy: false } });
  expect(found('visual-review-no-baseline')).not.toBeNull();
  expect(found('visual-review-capture-baseline')).not.toBeNull();
  expect(found('visual-review-capture-current')).toBeNull();
});

it('reports a refused action in the reader\'s language', async () => {
  await open({ ok: false, reason: 'frame-not-in-project' });
  expect(found('visual-review-failure')?.textContent).toBe('That Frame is not part of this Project.');
});

it('reports a capture problem with the case a person can act on', async () => {
  await open({ ok: false, reason: 'capture-failed', problem: 'not-visible' });
  expect(found('visual-review-failure')?.textContent).toBe('The Frame could not be captured while it was not visible.');
});

it('reports layout measurements when the Frame was resized, marking only what got worse', async () => {
  const narrow = facts({
    viewport: { width: 420, height: 900, devicePixelRatio: 2 },
    image: { width: 840, height: 1800 },
    layout: { viewportWidth: 420, viewportHeight: 900, documentWidth: 900, documentHeight: 1800, horizontalOverflow: 480, elementsPastViewport: 3, clippedElements: 1, scrollableElements: 2, clippedText: 1, inspectedElements: 120, complete: false },
  });
  await open({ ok: true, state: { ...readyState, latest: { ...readyState.latest, facts: narrow, metrics: null, incompatible: 'size-mismatch' } } });
  expect(found('visual-review-layout')).not.toBeNull();
  expect(found('visual-review-layout-viewport')?.textContent).toContain('1,440 px');
  expect(found('visual-review-layout-viewport')?.textContent).toContain('420 px');
  expect(found('visual-review-layout-overflow')?.textContent).toContain('480 px');
  expect(found('visual-review-layout-overflow')?.textContent).toContain('more than the baseline');
  expect(found('visual-review-layout-overflow')?.getAttribute('data-increased')).toBe('true');
  expect(found('visual-review-layout-text')?.textContent).toContain('heuristic');
  // Scroll containers are listed but never marked worse; the truncation is stated, not hidden.
  expect(found('visual-review-layout-scrollable')?.textContent).toContain('2');
  expect(found('visual-review-layout-scrollable')?.getAttribute('data-increased')).toBe('false');
  expect(found('visual-review-layout-incomplete')).not.toBeNull();
  expect(found('visual-review-incompatible')?.textContent).toContain('different sizes');
  // Both pictures stay inspectable even though they cannot be diffed.
  expect(document.querySelectorAll('[data-testid="visual-review-side"] img')).toHaveLength(2);
});

it('explains an incomparable pair and still offers the baseline actions', async () => {
  await open({
    ok: true,
    state: { ...readyState, latest: { ...readyState.latest, metrics: null, incompatible: 'size-mismatch' } },
  });
  expect(found('visual-review-incompatible')?.textContent).toContain('different sizes');
  expect(found('visual-review-modes')).toBeNull();
  expect(found('visual-review-replace-baseline')).not.toBeNull();
});

