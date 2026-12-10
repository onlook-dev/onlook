/**
 * Takes the evidence: reads what the page reports about itself, captures it through Onlook's
 * existing Frame capture path, and records the conditions honestly. It never changes the page's
 * styles or animation state; the one script it runs waits for fonts and paint, bounded.
 */

import type { VisualReviewCaptureFacts, VisualReviewCaptureProblem, VisualReviewFailure, VisualReviewLayout, VisualReviewViewport, VisualReviewWarning } from '@studio/events';
import { captureAgentFrame, evaluateInAgentFrame } from '../canvas/agent.js';
import { inspectPng } from './png.js';
import { layoutOf } from './store.js';

interface PageFacts {
  url: string;
  title: string;
  viewport: VisualReviewViewport;
  scroll: { x: number; y: number };
  fonts: 'loaded' | 'loading' | 'unknown';
  runningAnimations: number;
  layout: VisualReviewLayout;
}

/** Read-only, and bounded: a huge page is audited up to ELEMENT_LIMIT elements, never in full. */
const ELEMENT_LIMIT = 3000;

const FACTS_SCRIPT = `(() => {
  const fonts = document.fonts;
  const animations = typeof document.getAnimations === 'function'
    ? document.getAnimations().filter((animation) => animation.playState === 'running').length
    : 0;
  const root = document.documentElement;
  const body = document.body;
  const documentWidth = Math.max(root ? root.scrollWidth : 0, body ? body.scrollWidth : 0);
  const documentHeight = Math.max(root ? root.scrollHeight : 0, body ? body.scrollHeight : 0);
  let elementsPastViewport = 0;
  let clippedElements = 0;
  let clippedText = 0;
  let seen = 0;
  for (const element of body ? body.querySelectorAll('*') : []) {
    if (++seen > ${String(ELEMENT_LIMIT)}) break;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    if (rect.right > innerWidth + 1) elementsPastViewport += 1;
    if (element.scrollWidth <= element.clientWidth + 1) continue;
    const overflowX = getComputedStyle(element).overflowX;
    if (overflowX !== 'hidden' && overflowX !== 'clip' && overflowX !== 'auto' && overflowX !== 'scroll') continue;
    clippedElements += 1;
    if ((element.textContent || '').trim() !== '') clippedText += 1;
  }
  return {
    url: location.href,
    title: document.title,
    width: innerWidth,
    height: innerHeight,
    dpr: devicePixelRatio,
    scrollX: window.scrollX,
    scrollY: window.scrollY,
    fonts: fonts ? fonts.status : 'unknown',
    animations,
    layout: {
      viewportWidth: innerWidth,
      viewportHeight: innerHeight,
      documentWidth,
      documentHeight,
      horizontalOverflow: Math.max(0, documentWidth - innerWidth),
      elementsPastViewport,
      clippedElements,
      clippedText,
    },
  };
})()`;

/** Waits, bounded, for fonts and two paints. It reads and waits only: nothing in the page changes. */
const STABILIZE_SCRIPT = `(async () => {
  const fonts = document.fonts;
  if (fonts) await Promise.race([fonts.ready, new Promise((resolve) => setTimeout(resolve, 1500))]);
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  return fonts ? fonts.status : 'unknown';
})()`;

function parseFacts(value: string): PageFacts | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    const width = record['width'];
    const height = record['height'];
    const dpr = record['dpr'];
    if (typeof record['url'] !== 'string' || typeof width !== 'number' || typeof height !== 'number' || typeof dpr !== 'number') return null;
    if (!Number.isFinite(width) || !Number.isFinite(height) || !Number.isFinite(dpr) || width <= 0 || height <= 0 || dpr <= 0) return null;
    const fonts = record['fonts'] === 'loaded' || record['fonts'] === 'loading' ? record['fonts'] : 'unknown';
    const layout = layoutOf(record['layout']);
    return {
      url: record['url'],
      title: typeof record['title'] === 'string' ? record['title'] : '',
      viewport: { width, height, devicePixelRatio: dpr },
      scroll: {
        x: typeof record['scrollX'] === 'number' ? record['scrollX'] : 0,
        y: typeof record['scrollY'] === 'number' ? record['scrollY'] : 0,
      },
      fonts,
      runningAnimations: typeof record['animations'] === 'number' && record['animations'] >= 0 ? record['animations'] : 0,
      layout: layout ?? {
        viewportWidth: width,
        viewportHeight: height,
        documentWidth: width,
        documentHeight: height,
        horizontalOverflow: 0,
        elementsPastViewport: 0,
        clippedElements: 0,
        clippedText: 0,
      },
    };
  } catch {
    return null;
  }
}

/** Null when the page cannot be read right now; a capture may still be possible and is tried anyway. */
async function readPageFacts(projectRoot: string, frameId: string): Promise<PageFacts | null> {
  const read = await evaluateInAgentFrame(projectRoot, frameId, FACTS_SCRIPT);
  return read.ok && 'value' in read ? parseFacts(read.value) : null;
}

function problemOf(reason: string): VisualReviewCaptureProblem {
  if (reason.includes('FRAME_CAPTURE_TIMEOUT')) return 'timeout';
  if (reason.includes('FRAME_PAGE_CHANGED')) return 'page-changed';
  if (reason.includes('FRAME_VIEWPORT_CHANGED')) return 'viewport-changed';
  if (reason.includes('FRAME_NOT_VISIBLE')) return 'not-visible';
  if (reason.includes('has no live page')) return 'no-live-page';
  return 'other';
}

interface CaptureEvidence {
  png: Uint8Array;
  facts: VisualReviewCaptureFacts;
  warnings: VisualReviewWarning[];
}

export type CaptureOutcome =
  | { ok: true; evidence: CaptureEvidence }
  | { ok: false; reason: Extract<VisualReviewFailure, 'cancelled' | 'capture-failed'>; problem?: VisualReviewCaptureProblem };

export async function captureEvidence(
  projectRoot: string,
  frameId: string,
  frameName: string,
  signal: AbortSignal,
): Promise<CaptureOutcome> {
  if (signal.aborted) return { ok: false, reason: 'cancelled' };
  const before = await readPageFacts(projectRoot, frameId);
  if (signal.aborted) return { ok: false, reason: 'cancelled' };
  const captured = await captureAgentFrame(projectRoot, frameId, undefined, {
    mode: 'live-only',
    setupScript: STABILIZE_SCRIPT,
    signal,
  });
  if (!captured.ok) {
    if (signal.aborted) return { ok: false, reason: 'cancelled' };
    return { ok: false, reason: 'capture-failed', problem: problemOf(captured.reason) };
  }
  const after = await readPageFacts(projectRoot, frameId);
  if (signal.aborted) return { ok: false, reason: 'cancelled' };
  const png = Buffer.from(captured.pngBase64, 'base64');
  const image = inspectPng(png);
  if (image === null) return { ok: false, reason: 'capture-failed', problem: 'other' };
  const facts: VisualReviewCaptureFacts = {
    frameId,
    frameName,
    url: after?.url ?? before?.url ?? '',
    title: after?.title ?? before?.title ?? '',
    viewport: after?.viewport ?? before?.viewport ?? null,
    scroll: after?.scroll ?? before?.scroll ?? null,
    image,
    capturedAt: new Date().toISOString(),
    source: captured.source === 'fresh-page' ? 'fresh-page' : 'live-page',
    fonts: after?.fonts ?? 'unknown',
    runningAnimations: after?.runningAnimations ?? 0,
    layout: after?.layout ?? before?.layout ?? null,
  };
  const warnings: VisualReviewWarning[] = [];
  if (facts.source === 'fresh-page') warnings.push('fresh-page');
  if (facts.fonts === 'loading') warnings.push('fonts-loading');
  if (facts.runningAnimations > 0) warnings.push('animations-running');
  if (before !== null && after !== null
    && (before.viewport.width !== after.viewport.width || before.viewport.height !== after.viewport.height)) {
    warnings.push('resized-during-capture');
  }
  return { ok: true, evidence: { png, facts, warnings } };
}
