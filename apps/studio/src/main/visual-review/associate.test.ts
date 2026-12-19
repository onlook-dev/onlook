import { describe, expect, it } from 'bun:test';
import { associateCapture, parsePageFacts, type AssociationInput, type PageFacts } from './associate.js';

const page = (overrides: Partial<PageFacts> = {}): PageFacts => ({
  url: 'http://localhost:3000/',
  title: 'Home',
  timeOrigin: 1000,
  viewport: { width: 800, height: 600, devicePixelRatio: 1 },
  scroll: { x: 0, y: 0 },
  fonts: 'loaded',
  runningAnimations: 0,
  layout: null,
  ...overrides,
});

const input = (overrides: Partial<AssociationInput> = {}): AssociationInput => ({
  frameId: 'frame-1',
  frameName: 'Home',
  image: { width: 800, height: 600 },
  source: 'live-page',
  capturedAt: '2026-12-10T10:00:00.000Z',
  before: page(),
  after: page(),
  ...overrides,
});

describe('associating a capture with its metadata', () => {
  it('records the page when both sides are the same document at the same size', () => {
    const outcome = associateCapture(input());
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.facts.url).toBe('http://localhost:3000/');
    expect(outcome.facts.viewport).toEqual({ width: 800, height: 600, devicePixelRatio: 1 });
    expect(outcome.facts.scroll).toEqual({ x: 0, y: 0 });
    expect(outcome.warnings).toEqual([]);
  });

  it('refuses a replaced document', () => {
    expect(associateCapture(input({ after: page({ timeOrigin: 2000 }) }))).toEqual({ ok: false, problem: 'page-changed' });
  });

  it('refuses a navigation in the same document', () => {
    expect(associateCapture(input({ after: page({ url: 'http://localhost:3000/other' }) }))).toEqual({ ok: false, problem: 'page-changed' });
  });

  it('refuses a viewport or scale change', () => {
    for (const viewport of [
      { width: 801, height: 600, devicePixelRatio: 1 },
      { width: 800, height: 601, devicePixelRatio: 1 },
      { width: 800, height: 600, devicePixelRatio: 2 },
    ]) {
      expect(associateCapture(input({ after: page({ viewport }) }))).toEqual({ ok: false, problem: 'viewport-changed' });
    }
  });

  it('records an unknown scroll rather than a stale one, and says so', () => {
    const outcome = associateCapture(input({ after: page({ scroll: { x: 0, y: 120 } }) }));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.facts.scroll).toBeNull();
    expect(outcome.warnings).toContain('scroll-unverified');
  });

  it('keeps unavailable measurements unavailable, not zero', () => {
    const outcome = associateCapture(input({ after: page({ runningAnimations: null, layout: null }) }));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.facts.runningAnimations).toBeNull();
    expect(outcome.facts.layout).toBeNull();
    expect(outcome.warnings).not.toContain('animations-running');
  });

  it('carries the conditions that make a comparison less certain', () => {
    const outcome = associateCapture(input({
      source: 'fresh-page',
      after: page({ fonts: 'loading', runningAnimations: 3 }),
    }));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.warnings).toEqual(['fresh-page', 'fonts-loading', 'animations-running']);
  });
});

describe('reading the page report', () => {
  const report = (overrides: Record<string, unknown> = {}): string => JSON.stringify({
    url: 'http://localhost:3000/',
    title: 'Home',
    timeOrigin: 1234.5,
    width: 800,
    height: 600,
    dpr: 1,
    scrollX: 0,
    scrollY: 0,
    fonts: 'loaded',
    animations: 0,
    layout: {
      viewportWidth: 800, viewportHeight: 600, documentWidth: 800, documentHeight: 600,
      horizontalOverflow: 0, elementsPastViewport: 0, clippedElements: 0, scrollableElements: 0,
      clippedText: 0, inspectedElements: 10, complete: true,
    },
    ...overrides,
  });

  it('reads a whole report', () => {
    const facts = parsePageFacts(report());
    expect(facts?.timeOrigin).toBe(1234.5);
    expect(facts?.layout?.complete).toBe(true);
  });

  it('keeps a measured zero as zero', () => {
    const facts = parsePageFacts(report());
    expect(facts?.layout?.horizontalOverflow).toBe(0);
    expect(facts?.layout?.clippedElements).toBe(0);
  });

  it('answers nothing for a malformed or incomplete report', () => {
    expect(parsePageFacts('not json')).toBeNull();
    expect(parsePageFacts(JSON.stringify({ url: 'http://x/' }))).toBeNull();
    expect(parsePageFacts(report({ timeOrigin: 'now' }))).toBeNull();
  });

  it('leaves an incomplete layout unknown rather than zero-filled', () => {
    const facts = parsePageFacts(report({ layout: { viewportWidth: 800, viewportHeight: 600 } }));
    expect(facts?.layout).toBeNull();
  });
});
