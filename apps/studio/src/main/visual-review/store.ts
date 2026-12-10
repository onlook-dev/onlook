/**
 * A Project's Visual Review evidence on disk, under `stateRoot()/visual-review/<workspace hash>/`.
 * Frames are keyed by a hash of their id, so nothing a person can name reaches a path, and every
 * read is answered only from the sending Project's own directory.
 */

import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type {
  ImageBytes,
  VisualReviewBaseline,
  VisualReviewCaptureFacts,
  VisualReviewComparison,
  VisualReviewFrameState,
  VisualReviewImageKind,
  VisualReviewIncompatibility,
  VisualReviewLayout,
  VisualReviewMetrics,
  VisualReviewWarning,
} from '@studio/events';
import { workspaceHash } from '../lib/canonical-path.js';
import { writeAtomicFile } from '../fs-atomic.js';
import { stateRoot } from '../state/root.js';
import { inspectPng, VISUAL_REVIEW_MAX_BYTES } from './png.js';

/** Manifest kept small enough to read in one synchronous gulp. */
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;

/** One comparison is kept per Frame: the panel shows the latest, and older ones would grow storage unread. */
const MAX_COMPARISONS_PER_FRAME = 1;

const IMAGE_FILE = /^(?:baseline|current|diff)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/;

interface StoredBaseline {
  id: string;
  png: string;
  facts: VisualReviewCaptureFacts;
  savedAt: string;
}

interface StoredComparison {
  id: string;
  baselineId: string;
  currentPng: string;
  diffPng: string | null;
  facts: VisualReviewCaptureFacts;
  baselineFacts: VisualReviewCaptureFacts;
  metrics: VisualReviewMetrics | null;
  warnings: VisualReviewWarning[];
  incompatible: VisualReviewIncompatibility | null;
  comparedAt: string;
}

interface StoredFrame {
  baseline: StoredBaseline | null;
  comparisons: StoredComparison[];
}

interface Manifest {
  version: 1;
  frames: Record<string, StoredFrame>;
}

export type StoreProblem = 'unreadable-evidence' | 'write-failed';

export class VisualReviewStoreError extends Error {
  readonly problem: StoreProblem;

  constructor(problem: StoreProblem) {
    super(problem);
    this.name = 'VisualReviewStoreError';
    this.problem = problem;
  }
}

function rootFor(cwd: string): string {
  return join(stateRoot(), 'visual-review', workspaceHash(cwd));
}

function manifestPath(cwd: string): string {
  return join(rootFor(cwd), 'manifest.json');
}

function frameKey(frameId: string): string {
  return createHash('sha256').update(frameId).digest('hex').slice(0, 24);
}

function frameDir(cwd: string, frameId: string): string {
  return join(rootFor(cwd), frameKey(frameId));
}

function emptyManifest(): Manifest {
  return { version: 1, frames: {} };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringField(value: Record<string, unknown>, key: string): string | null {
  const field = value[key];
  return typeof field === 'string' && field !== '' ? field : null;
}

/** A page can report anything; every measurement is kept only as a bounded, non-negative number. */
export function layoutOf(value: unknown): VisualReviewLayout | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const read = (key: string): number | null => {
    const field = record[key];
    return typeof field === 'number' && Number.isFinite(field) && field >= 0 && field <= 1e9 ? field : null;
  };
  const viewportWidth = read('viewportWidth');
  const viewportHeight = read('viewportHeight');
  if (viewportWidth === null || viewportHeight === null || viewportWidth <= 0 || viewportHeight <= 0) return null;
  return {
    viewportWidth,
    viewportHeight,
    documentWidth: read('documentWidth') ?? viewportWidth,
    documentHeight: read('documentHeight') ?? viewportHeight,
    horizontalOverflow: read('horizontalOverflow') ?? 0,
    elementsPastViewport: read('elementsPastViewport') ?? 0,
    clippedElements: read('clippedElements') ?? 0,
    clippedText: read('clippedText') ?? 0,
  };
}

function factsOf(value: unknown): VisualReviewCaptureFacts | null {
  if (!isRecord(value)) return null;
  const frameId = stringField(value, 'frameId');
  const url = stringField(value, 'url');
  const capturedAt = stringField(value, 'capturedAt');
  const image = value['image'];
  if (frameId === null || url === null || capturedAt === null || !isRecord(image)) return null;
  const width = image['width'];
  const height = image['height'];
  if (typeof width !== 'number' || typeof height !== 'number' || width < 1 || height < 1) return null;
  const source = value['source'] === 'fresh-page' ? 'fresh-page' : 'live-page';
  const fonts = value['fonts'] === 'loaded' || value['fonts'] === 'loading' ? value['fonts'] : 'unknown';
  const viewport = isRecord(value['viewport'])
    && typeof value['viewport']['width'] === 'number'
    && typeof value['viewport']['height'] === 'number'
    && typeof value['viewport']['devicePixelRatio'] === 'number'
    ? { width: value['viewport']['width'], height: value['viewport']['height'], devicePixelRatio: value['viewport']['devicePixelRatio'] }
    : null;
  const scroll = isRecord(value['scroll']) && typeof value['scroll']['x'] === 'number' && typeof value['scroll']['y'] === 'number'
    ? { x: value['scroll']['x'], y: value['scroll']['y'] }
    : null;
  return {
    frameId,
    frameName: typeof value['frameName'] === 'string' ? value['frameName'] : '',
    url,
    title: typeof value['title'] === 'string' ? value['title'] : '',
    viewport,
    scroll,
    image: { width, height },
    capturedAt,
    source,
    fonts,
    runningAnimations: typeof value['runningAnimations'] === 'number' ? value['runningAnimations'] : 0,
    layout: layoutOf(value['layout']),
  };
}

function baselineOf(value: unknown): StoredBaseline | null {
  if (!isRecord(value)) return null;
  const id = stringField(value, 'id');
  const png = stringField(value, 'png');
  const savedAt = stringField(value, 'savedAt');
  const facts = factsOf(value['facts']);
  if (id === null || png === null || savedAt === null || facts === null || !IMAGE_FILE.test(png)) return null;
  return { id, png, facts, savedAt };
}

function regionsOf(value: unknown): VisualReviewMetrics['regions'] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((region) => {
    if (!isRecord(region)) return [];
    const { x, y, width, height, changedPixels } = region;
    return [x, y, width, height, changedPixels].every((field) => typeof field === 'number' && Number.isFinite(field))
      ? [{ x: x as number, y: y as number, width: width as number, height: height as number, changedPixels: changedPixels as number }]
      : [];
  });
}

function metricsOf(value: unknown): VisualReviewMetrics | null {
  if (!isRecord(value)) return null;
  const { totalPixels, changedPixels, percentChanged, antialiasedPixels } = value;
  if (![totalPixels, changedPixels, percentChanged, antialiasedPixels].every((field) => typeof field === 'number' && Number.isFinite(field))) return null;
  return {
    totalPixels: totalPixels as number,
    changedPixels: changedPixels as number,
    percentChanged: percentChanged as number,
    antialiasedPixels: antialiasedPixels as number,
    regions: regionsOf(value['regions']),
    regionsTruncated: value['regionsTruncated'] === true,
  };
}

const WARNINGS: readonly VisualReviewWarning[] = ['fresh-page', 'baseline-fresh-page', 'fonts-loading', 'animations-running', 'scroll-differs', 'resized-during-capture'];
const INCOMPATIBILITIES: readonly VisualReviewIncompatibility[] = ['size-mismatch', 'url-changed', 'viewport-changed', 'unreadable-image'];

function comparisonOf(value: unknown): StoredComparison | null {
  if (!isRecord(value)) return null;
  const id = stringField(value, 'id');
  const baselineId = stringField(value, 'baselineId');
  const currentPng = stringField(value, 'currentPng');
  const comparedAt = stringField(value, 'comparedAt');
  const facts = factsOf(value['facts']);
  const baselineFacts = factsOf(value['baselineFacts']);
  if (id === null || baselineId === null || currentPng === null || comparedAt === null || facts === null || baselineFacts === null || !IMAGE_FILE.test(currentPng)) return null;
  const diffPng = typeof value['diffPng'] === 'string' && IMAGE_FILE.test(value['diffPng']) ? value['diffPng'] : null;
  const warnings = Array.isArray(value['warnings']) ? value['warnings'].filter((warning): warning is VisualReviewWarning => WARNINGS.includes(warning as VisualReviewWarning)) : [];
  const incompatible = INCOMPATIBILITIES.includes(value['incompatible'] as VisualReviewIncompatibility) ? value['incompatible'] as VisualReviewIncompatibility : null;
  return { id, baselineId, currentPng, diffPng, facts, baselineFacts, metrics: metricsOf(value['metrics']), warnings, incompatible, comparedAt };
}

function frameOf(value: unknown): StoredFrame {
  if (!isRecord(value)) return { baseline: null, comparisons: [] };
  return {
    baseline: baselineOf(value['baseline']),
    comparisons: Array.isArray(value['comparisons'])
      ? value['comparisons'].flatMap((comparison) => {
          const parsed = comparisonOf(comparison);
          return parsed === null ? [] : [parsed];
        }).slice(0, MAX_COMPARISONS_PER_FRAME)
      : [],
  };
}

function parseManifest(text: string): Manifest {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed) || parsed['version'] !== 1 || !isRecord(parsed['frames'])) throw new Error('manifest is not version 1');
  const frames: Record<string, StoredFrame> = {};
  for (const [frameId, value] of Object.entries(parsed['frames'])) {
    if (frameId === '') continue;
    frames[frameId] = frameOf(value);
  }
  return { version: 1, frames };
}

/** An unreadable manifest keeps its bytes: it is the person's evidence, and a later build may read it. */
function readManifest(cwd: string): Manifest {
  const path = manifestPath(cwd);
  let text: string;
  try {
    if (statSync(path).size > MAX_MANIFEST_BYTES) throw new VisualReviewStoreError('unreadable-evidence');
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyManifest();
    throw error instanceof VisualReviewStoreError ? error : new VisualReviewStoreError('unreadable-evidence');
  }
  try {
    return parseManifest(text);
  } catch {
    throw new VisualReviewStoreError('unreadable-evidence');
  }
}

function writeManifest(cwd: string, manifest: Manifest): void {
  try {
    writeAtomicFile(manifestPath(cwd), JSON.stringify(manifest), { mode: 0o600 });
  } catch {
    throw new VisualReviewStoreError('write-failed');
  }
}

function writePng(cwd: string, frameId: string, name: string, png: Uint8Array): void {
  try {
    writeAtomicFile(join(frameDir(cwd, frameId), name), Buffer.from(png), { mode: 0o600 });
  } catch {
    throw new VisualReviewStoreError('write-failed');
  }
}

function removePng(cwd: string, frameId: string, name: string | null): void {
  if (name === null || !IMAGE_FILE.test(name)) return;
  try {
    rmSync(join(frameDir(cwd, frameId), name), { force: true });
  } catch {
    // A file that cannot be removed is pruned the next time the Project's directory is cleared.
  }
}

export function visualReviewStateOf(cwd: string, frameId: string): VisualReviewFrameState {
  const manifest = readManifest(cwd);
  const frame = manifest.frames[frameId];
  const baseline: VisualReviewBaseline | null = frame?.baseline === null || frame?.baseline === undefined
    ? null
    : { id: frame.baseline.id, facts: frame.baseline.facts, savedAt: frame.baseline.savedAt };
  const latest: VisualReviewComparison | null = frame?.comparisons[0] === undefined
    ? null
    : {
        id: frame.comparisons[0].id,
        baselineId: frame.comparisons[0].baselineId,
        facts: frame.comparisons[0].facts,
        baselineFacts: frame.comparisons[0].baselineFacts,
        metrics: frame.comparisons[0].metrics,
        warnings: frame.comparisons[0].warnings,
        incompatible: frame.comparisons[0].incompatible,
        comparedAt: frame.comparisons[0].comparedAt,
      };
  return { frameId, baseline, latest, busy: false };
}

export function hasBaseline(cwd: string, frameId: string): boolean {
  return readManifest(cwd).frames[frameId]?.baseline != null;
}

export function saveBaseline(cwd: string, frameId: string, png: Uint8Array, facts: VisualReviewCaptureFacts): void {
  const manifest = readManifest(cwd);
  const frame = manifest.frames[frameId] ?? { baseline: null, comparisons: [] };
  const previous = frame.baseline;
  const id = randomUUID();
  const name = `baseline-${id}.png`;
  writePng(cwd, frameId, name, png);
  for (const comparison of frame.comparisons) {
    removePng(cwd, frameId, comparison.currentPng);
    removePng(cwd, frameId, comparison.diffPng);
  }
  removePng(cwd, frameId, previous?.png ?? null);
  manifest.frames[frameId] = {
    baseline: { id, png: name, facts, savedAt: new Date().toISOString() },
    comparisons: [],
  };
  writeManifest(cwd, manifest);
}

export interface ComparisonInput {
  facts: VisualReviewCaptureFacts;
  baselineFacts: VisualReviewCaptureFacts;
  currentPng: Uint8Array;
  diffPng: Uint8Array | null;
  metrics: VisualReviewMetrics | null;
  warnings: VisualReviewWarning[];
  incompatible: VisualReviewIncompatibility | null;
}

export function saveComparison(cwd: string, frameId: string, input: ComparisonInput): void {
  const manifest = readManifest(cwd);
  const frame = manifest.frames[frameId];
  if (frame?.baseline == null) throw new VisualReviewStoreError('unreadable-evidence');
  const id = randomUUID();
  const currentPng = `current-${id}.png`;
  const diffPng = input.diffPng === null ? null : `diff-${id}.png`;
  writePng(cwd, frameId, currentPng, input.currentPng);
  if (input.diffPng !== null && diffPng !== null) writePng(cwd, frameId, diffPng, input.diffPng);
  for (const old of frame.comparisons) {
    removePng(cwd, frameId, old.currentPng);
    removePng(cwd, frameId, old.diffPng);
  }
  frame.comparisons = [{
    id,
    baselineId: frame.baseline.id,
    currentPng,
    diffPng,
    facts: input.facts,
    baselineFacts: input.baselineFacts,
    metrics: input.metrics,
    warnings: input.warnings,
    incompatible: input.incompatible,
    comparedAt: new Date().toISOString(),
  }];
  writeManifest(cwd, manifest);
}

export function deleteBaseline(cwd: string, frameId: string): boolean {
  const manifest = readManifest(cwd);
  const frame = manifest.frames[frameId];
  if (frame?.baseline == null) return false;
  removePng(cwd, frameId, frame.baseline.png);
  for (const comparison of frame.comparisons) {
    removePng(cwd, frameId, comparison.currentPng);
    removePng(cwd, frameId, comparison.diffPng);
  }
  delete manifest.frames[frameId];
  writeManifest(cwd, manifest);
  return true;
}

/** Evidence for a Project that is being forgotten; a missing directory is the normal empty case. */
export function clearVisualReview(cwd: string): void {
  rmSync(rootFor(cwd), { recursive: true, force: true });
}

export function readVisualReviewImage(cwd: string, frameId: string, kind: VisualReviewImageKind, comparisonId?: string): ImageBytes | null {
  const manifest = readManifest(cwd);
  const frame = manifest.frames[frameId];
  if (frame === undefined) return null;
  let name: string | null = null;
  if (kind === 'baseline') {
    name = frame.baseline?.png ?? null;
  } else {
    const comparison = comparisonId === undefined
      ? frame.comparisons[0]
      : frame.comparisons.find((candidate) => candidate.id === comparisonId);
    name = comparison === undefined ? null : kind === 'current' ? comparison.currentPng : comparison.diffPng;
  }
  if (name === null || !IMAGE_FILE.test(name)) return null;
  const path = join(frameDir(cwd, frameId), name);
  try {
    if (statSync(path).size > VISUAL_REVIEW_MAX_BYTES) return null;
    const bytes = readFileSync(path);
    if (inspectPng(bytes) === null) return null;
    return { bytes, mediaType: 'image/png' };
  } catch {
    return null;
  }
}
