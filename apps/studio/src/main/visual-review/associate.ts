/**
 * Whether a captured image can be said to show the page the metadata describes. Pure, so the
 * identity rules are testable without Electron: the page is read on both sides of the capture,
 * and anything that changed around it refuses the evidence rather than mixing two documents.
 */

import type { VisualReviewCaptureFacts, VisualReviewCaptureProblem, VisualReviewLayout, VisualReviewViewport, VisualReviewWarning } from '@studio/events';

/** A page can report anything; every measurement is kept only as a bounded, non-negative number. Missing is null, never zero. */
export function layoutOf(value: unknown): VisualReviewLayout | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const read = (key: string): number | null => {
    const field = record[key];
    return typeof field === 'number' && Number.isFinite(field) && field >= 0 && field <= 1e9 ? field : null;
  };
  const viewportWidth = read('viewportWidth');
  const viewportHeight = read('viewportHeight');
  const documentWidth = read('documentWidth');
  const documentHeight = read('documentHeight');
  const horizontalOverflow = read('horizontalOverflow');
  const elementsPastViewport = read('elementsPastViewport');
  const clippedElements = read('clippedElements');
  const scrollableElements = read('scrollableElements');
  const clippedText = read('clippedText');
  const inspectedElements = read('inspectedElements');
  if (viewportWidth === null || viewportHeight === null || viewportWidth <= 0 || viewportHeight <= 0) return null;
  if (documentWidth === null || documentHeight === null || horizontalOverflow === null) return null;
  if (elementsPastViewport === null || clippedElements === null || scrollableElements === null || clippedText === null || inspectedElements === null) return null;
  return {
    viewportWidth,
    viewportHeight,
    documentWidth,
    documentHeight,
    horizontalOverflow,
    elementsPastViewport,
    clippedElements,
    scrollableElements,
    clippedText,
    inspectedElements,
    complete: record['complete'] === true,
  };
}

export interface PageFacts {
  url: string;
  title: string;
  /** Changes with every new document, and not on a same-document route change. */
  timeOrigin: number;
  viewport: VisualReviewViewport;
  scroll: { x: number; y: number };
  fonts: 'loaded' | 'loading' | 'unknown';
  runningAnimations: number | null;
  layout: VisualReviewLayout | null;
}

export function parsePageFacts(value: string): PageFacts | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    const width = record['width'];
    const height = record['height'];
    const dpr = record['dpr'];
    const timeOrigin = record['timeOrigin'];
    if (typeof record['url'] !== 'string' || typeof width !== 'number' || typeof height !== 'number' || typeof dpr !== 'number') return null;
    if (typeof timeOrigin !== 'number' || !Number.isFinite(timeOrigin)) return null;
    if (!Number.isFinite(width) || !Number.isFinite(height) || !Number.isFinite(dpr) || width <= 0 || height <= 0 || dpr <= 0) return null;
    const fonts = record['fonts'] === 'loaded' || record['fonts'] === 'loading' ? record['fonts'] : 'unknown';
    return {
      url: record['url'],
      title: typeof record['title'] === 'string' ? record['title'] : '',
      timeOrigin,
      viewport: { width, height, devicePixelRatio: dpr },
      scroll: {
        x: typeof record['scrollX'] === 'number' ? record['scrollX'] : 0,
        y: typeof record['scrollY'] === 'number' ? record['scrollY'] : 0,
      },
      fonts,
      runningAnimations: typeof record['animations'] === 'number' && record['animations'] >= 0 ? record['animations'] : null,
      layout: layoutOf(record['layout']),
    };
  } catch {
    return null;
  }
}

export type Association =
  | { ok: true; facts: VisualReviewCaptureFacts; warnings: VisualReviewWarning[] }
  | { ok: false; problem: VisualReviewCaptureProblem };

export interface AssociationInput {
  frameId: string;
  frameName: string;
  image: { width: number; height: number };
  source: 'live-page' | 'fresh-page';
  capturedAt: string;
  before: PageFacts;
  after: PageFacts;
}

/**
 * The metadata for one image, or the reason it cannot be trusted. A different document or a
 * different viewport on either side refuses it; a scroll that moved is recorded as unknown,
 * because the image may show either position.
 */
export function associateCapture(input: AssociationInput): Association {
  const { before, after } = input;
  if (after.timeOrigin !== before.timeOrigin || after.url !== before.url) return { ok: false, problem: 'page-changed' };
  if (after.viewport.width !== before.viewport.width
    || after.viewport.height !== before.viewport.height
    || after.viewport.devicePixelRatio !== before.viewport.devicePixelRatio) {
    return { ok: false, problem: 'viewport-changed' };
  }
  const sameScroll = after.scroll.x === before.scroll.x && after.scroll.y === before.scroll.y;
  const facts: VisualReviewCaptureFacts = {
    frameId: input.frameId,
    frameName: input.frameName,
    url: after.url,
    title: after.title,
    viewport: after.viewport,
    scroll: sameScroll ? after.scroll : null,
    image: input.image,
    capturedAt: input.capturedAt,
    source: input.source,
    fonts: after.fonts,
    runningAnimations: after.runningAnimations,
    layout: after.layout,
  };
  const warnings: VisualReviewWarning[] = [];
  if (facts.source === 'fresh-page') warnings.push('fresh-page');
  if (facts.fonts === 'loading') warnings.push('fonts-loading');
  if (facts.runningAnimations !== null && facts.runningAnimations > 0) warnings.push('animations-running');
  if (!sameScroll) warnings.push('scroll-unverified');
  return { ok: true, facts, warnings };
}
