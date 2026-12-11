/**
 * Takes the evidence: reads what the page reports about itself on both sides of the capture,
 * captures through Onlook's existing Frame capture path, and records the conditions honestly.
 * It never changes the page's styles or animation state; the one script it runs waits for fonts
 * and paint, bounded.
 *
 * A capture is kept only when the page on both sides is the same document at the same size: see
 * `associate.ts` for the identity rules.
 */

import type { VisualReviewCaptureFacts, VisualReviewCaptureProblem, VisualReviewFailure, VisualReviewWarning } from '@studio/events';
import { captureAgentFrame, evaluateInAgentFrame } from '../canvas/agent.js';
import { associateCapture, parsePageFacts, type PageFacts } from './associate.js';
import { inspectPng } from './png.js';

/** Read-only, and bounded: a huge page is audited up to ELEMENT_LIMIT elements, never in full. */
const ELEMENT_LIMIT = 3000;

const FACTS_SCRIPT = `(() => {
  const fonts = document.fonts;
  const animations = typeof document.getAnimations === 'function'
    ? document.getAnimations().filter((animation) => animation.playState === 'running').length
    : null;
  const root = document.documentElement;
  const body = document.body;
  const documentWidth = Math.max(root ? root.scrollWidth : 0, body ? body.scrollWidth : 0);
  const documentHeight = Math.max(root ? root.scrollHeight : 0, body ? body.scrollHeight : 0);
  const all = body ? body.querySelectorAll('*') : [];
  const complete = all.length <= ${String(ELEMENT_LIMIT)};
  let elementsPastViewport = 0;
  let clippedElements = 0;
  let scrollableElements = 0;
  let clippedText = 0;
  let inspectedElements = 0;
  for (const element of all) {
    if (inspectedElements >= ${String(ELEMENT_LIMIT)}) break;
    inspectedElements += 1;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    if (rect.right > innerWidth + 1) elementsPastViewport += 1;
    if (element.scrollWidth <= element.clientWidth + 1) continue;
    const overflowX = getComputedStyle(element).overflowX;
    if (overflowX === 'hidden' || overflowX === 'clip') {
      clippedElements += 1;
      if ((element.textContent || '').trim() !== '') clippedText += 1;
    } else if (overflowX === 'auto' || overflowX === 'scroll') {
      scrollableElements += 1;
    }
  }
  return {
    url: location.href,
    title: document.title,
    timeOrigin: performance.timeOrigin,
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
      scrollableElements,
      clippedText,
      inspectedElements,
      complete,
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

/** Null when the page cannot be read right now; a capture then cannot be verified on that side. */
async function readPageFacts(projectRoot: string, frameId: string): Promise<PageFacts | null> {
  const read = await evaluateInAgentFrame(projectRoot, frameId, FACTS_SCRIPT);
  return read.ok && 'value' in read ? parsePageFacts(read.value) : null;
}

function problemOf(reason: string): VisualReviewCaptureProblem {
  if (reason.includes('FRAME_CAPTURE_TIMEOUT')) return 'timeout';
  if (reason.includes('FRAME_PAGE_CHANGED')) return 'page-changed';
  if (reason.includes('FRAME_VIEWPORT_CHANGED')) return 'viewport-changed';
  if (reason.includes('FRAME_NOT_VISIBLE')) return 'not-visible';
  if (reason.includes('has no live page')) return 'no-live-page';
  return 'other';
}

export interface CaptureEvidence {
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
  if (before === null) return { ok: false, reason: 'capture-failed', problem: 'unverified' };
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
  if (after === null) return { ok: false, reason: 'capture-failed', problem: 'unverified' };
  const png = Buffer.from(captured.pngBase64, 'base64');
  const image = inspectPng(png);
  if (image === null) return { ok: false, reason: 'capture-failed', problem: 'other' };
  const associated = associateCapture({
    frameId,
    frameName,
    image,
    source: captured.source === 'fresh-page' ? 'fresh-page' : 'live-page',
    capturedAt: new Date().toISOString(),
    before,
    after,
  });
  if (!associated.ok) return { ok: false, reason: 'capture-failed', problem: associated.problem };
  return { ok: true, evidence: { png, facts: associated.facts, warnings: associated.warnings } };
}
