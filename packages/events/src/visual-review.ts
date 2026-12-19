/** One Frame's appearance kept as evidence, and what comparing it with a later capture found. */

/** The three pictures a review can show: what was there, what is there now, and their difference. */
export type VisualReviewImageKind = 'baseline' | 'current' | 'diff';

/** What the page reported about itself when it was captured. CSS pixels, not image pixels. */
export interface VisualReviewViewport {
  width: number;
  height: number;
  devicePixelRatio: number;
}

/**
 * What a read-only audit measured in the page at capture time. Counts and sizes are
 * observations; `clippedText` is a heuristic, since content can be cut off on purpose.
 */
export interface VisualReviewLayout {
  viewportWidth: number;
  viewportHeight: number;
  documentWidth: number;
  documentHeight: number;
  /** How far the page can scroll horizontally, in CSS pixels; 0 when it fits. */
  horizontalOverflow: number;
  /** Elements whose own box reaches past the viewport's right edge. */
  elementsPastViewport: number;
  /** Elements whose content is wider than their box while an ancestor clips it. */
  clippedElements: number;
  /** Elements with a scroll container that has more content than it shows: scrollable on purpose. */
  scrollableElements: number;
  /** Text-bearing elements among the clipped ones. */
  clippedText: number;
  /** How many elements the audit looked at. */
  inspectedElements: number;
  /** False when the page held more elements than the audit inspects, so the counts are a lower bound. */
  complete: boolean;
}

/** Everything needed to say honestly whether two captures are comparable. */
export interface VisualReviewCaptureFacts {
  frameId: string;
  frameName: string;
  /** The page's own address at capture time, not the Frame's saved home URL. */
  url: string;
  title: string;
  /** The page's CSS viewport, or null when its page was not mounted to read (an off-page fresh capture). */
  viewport: VisualReviewViewport | null;
  scroll: { x: number; y: number } | null;
  /** The PNG's own size in pixels. */
  image: { width: number; height: number };
  /** ISO 8601. */
  capturedAt: string;
  /** `fresh-page` means Onlook loaded the saved URL off-screen instead of reading the live Frame. */
  source: 'live-page' | 'fresh-page';
  fonts: 'loaded' | 'loading' | 'unknown';
  /** Running Web Animations at capture time; null when the page could not be asked. */
  runningAnimations: number | null;
  /** The responsive audit, or null when the page was not mounted to read. */
  layout: VisualReviewLayout | null;
}

export interface VisualReviewBaseline {
  id: string;
  facts: VisualReviewCaptureFacts;
  /** ISO 8601. */
  savedAt: string;
}

/** A box a difference falls inside, in image pixels. */
export interface VisualReviewRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  changedPixels: number;
}

export interface VisualReviewMetrics {
  totalPixels: number;
  changedPixels: number;
  /** 0-100, one decimal is plenty of precision for a percentage of a whole image. */
  percentChanged: number;
  /** Pixels that differ but look like antialiasing, counted apart rather than as changes. */
  antialiasedPixels: number;
  /** Changed areas grouped together, largest first, capped. */
  regions: VisualReviewRegion[];
  /** True when more regions were found than the cap keeps. */
  regionsTruncated: boolean;
}

/** Conditions that make a comparison less trustworthy than the numbers alone suggest. */
export type VisualReviewWarning =
  | 'fresh-page'
  | 'baseline-fresh-page'
  | 'fonts-loading'
  | 'animations-running'
  | 'scroll-differs'
  | 'scroll-unverified'
  | 'resized-during-capture';

/** Why no difference could be produced at all. */
export type VisualReviewIncompatibility =
  | 'size-mismatch'
  | 'url-changed'
  | 'viewport-changed'
  | 'unreadable-image';

export interface VisualReviewComparison {
  id: string;
  baselineId: string;
  facts: VisualReviewCaptureFacts;
  baselineFacts: VisualReviewCaptureFacts;
  metrics: VisualReviewMetrics | null;
  warnings: VisualReviewWarning[];
  incompatible: VisualReviewIncompatibility | null;
  /** ISO 8601. */
  comparedAt: string;
}

/** One Frame's whole review state, as the panel reads it. */
export interface VisualReviewFrameState {
  frameId: string;
  baseline: VisualReviewBaseline | null;
  latest: VisualReviewComparison | null;
  /** A capture is running for this Frame right now. */
  busy: boolean;
}

/** Why a capture or a review action did not produce evidence. */
export type VisualReviewFailure =
  | 'frame-not-in-project'
  | 'frame-unavailable'
  | 'busy'
  | 'cancelled'
  | 'capture-failed'
  | 'compare-failed'
  | 'overloaded'
  | 'no-baseline'
  | 'baseline-exists'
  | 'unreadable-evidence'
  | 'unsupported-evidence'
  | 'write-failed'
  | 'project-closed';

/** The capture's own refusal, reduced to the cases a person can act on. */
export type VisualReviewCaptureProblem =
  | 'not-visible'
  | 'timeout'
  | 'page-changed'
  | 'viewport-changed'
  | 'no-live-page'
  | 'unverified'
  | 'other';

export type VisualReviewOutcome =
  | { ok: true; state: VisualReviewFrameState }
  | { ok: false; reason: VisualReviewFailure; problem?: VisualReviewCaptureProblem };

export interface VisualReviewFrameRequest {
  frameId: string;
}

export interface VisualReviewCaptureBaselineRequest extends VisualReviewFrameRequest {
  /** Refuse when a baseline exists unless this is true, so replacing is always a deliberate act. */
  replace?: boolean;
}

export interface VisualReviewImageRequest extends VisualReviewFrameRequest {
  kind: VisualReviewImageKind;
  /** Names the comparison for `current` and `diff`; ignored for `baseline`. */
  comparisonId?: string;
}
