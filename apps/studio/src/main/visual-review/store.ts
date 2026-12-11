/**
 * A Project's Visual Review evidence on disk, under `stateRoot()/visual-review/<workspace hash>/`.
 * Frames are keyed by a hash of their id, so nothing a person can name reaches a path, and every
 * read is answered only from the sending Project's own directory.
 *
 * A write is a transaction: new pictures are written beside the old ones, the manifest is the
 * commit point, and obsolete files are removed only after it lands. A failure before the commit
 * removes only what it wrote; a failure after it cannot invalidate evidence that is committed.
 */

import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type {
  ImageBytes,
  VisualReviewBaseline,
  VisualReviewCaptureFacts,
  VisualReviewComparison,
  VisualReviewFrameState,
  VisualReviewImageKind,
  VisualReviewIncompatibility,
  VisualReviewMetrics,
  VisualReviewWarning,
} from '@studio/events';
import { workspaceHash } from '../lib/canonical-path.js';
import { writeAtomicFile } from '../fs-atomic.js';
import { stateRoot } from '../state/root.js';
import { layoutOf } from './associate.js';
import { inspectPng, VISUAL_REVIEW_MAX_BYTES } from './png.js';

const MANIFEST_VERSION = 1;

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
  /** Entries this build could not read, kept verbatim so a later build (or the person) still has them. */
  preserved: Record<string, unknown>;
}

export type StoreProblem = 'unreadable-evidence' | 'unsupported-evidence' | 'write-failed' | 'project-closed';

export class VisualReviewStoreError extends Error {
  readonly problem: StoreProblem;

  constructor(problem: StoreProblem) {
    super(problem);
    this.name = 'VisualReviewStoreError';
    this.problem = problem;
  }
}

interface StoreWrites {
  writeFile: (path: string, data: string | Buffer, options?: { mode?: number }) => void;
  removeFile: (path: string) => void;
}

const realWrites: StoreWrites = {
  writeFile: (path, data, options) => writeAtomicFile(path, data, options),
  removeFile: (path) => rmSync(path, { force: true }),
};

let writes: StoreWrites = realWrites;

/** Fault injection for the transaction tests; every field falls back to the real write. */
export function setVisualReviewWritesForTesting(next?: Partial<StoreWrites>): void {
  writes = { ...realWrites, ...next };
}

/** Projects whose evidence was deleted in this run; a late capture must not recreate it. */
const forgotten = new Set<string>();

export function resetVisualReviewStoreForTesting(): void {
  forgotten.clear();
  writes = realWrites;
}

function assertWritable(cwd: string): void {
  if (forgotten.has(workspaceHash(cwd))) throw new VisualReviewStoreError('project-closed');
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
  return { version: 1, frames: {}, preserved: {} };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringField(value: Record<string, unknown>, key: string): string | null {
  const field = value[key];
  return typeof field === 'string' && field !== '' ? field : null;
}

function finiteField(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1e9 ? value : null;
}

function viewportOf(value: unknown): VisualReviewCaptureFacts['viewport'] {
  if (!isRecord(value)) return null;
  const width = finiteField(value['width']);
  const height = finiteField(value['height']);
  const devicePixelRatio = finiteField(value['devicePixelRatio']);
  return width === null || height === null || devicePixelRatio === null || width <= 0 || height <= 0 || devicePixelRatio <= 0
    ? null
    : { width, height, devicePixelRatio };
}

function scrollOf(value: unknown): VisualReviewCaptureFacts['scroll'] {
  if (!isRecord(value)) return null;
  const x = finiteField(value['x']);
  const y = finiteField(value['y']);
  return x === null || y === null ? null : { x, y };
}

function factsOf(value: unknown): VisualReviewCaptureFacts | null {
  if (!isRecord(value)) return null;
  const frameId = stringField(value, 'frameId');
  const url = stringField(value, 'url');
  const capturedAt = stringField(value, 'capturedAt');
  const image = value['image'];
  if (frameId === null || url === null || capturedAt === null || !isRecord(image)) return null;
  const width = finiteField(image['width']);
  const height = finiteField(image['height']);
  if (width === null || height === null || width < 1 || height < 1) return null;
  return {
    frameId,
    frameName: typeof value['frameName'] === 'string' ? value['frameName'] : '',
    url,
    title: typeof value['title'] === 'string' ? value['title'] : '',
    viewport: viewportOf(value['viewport']),
    scroll: scrollOf(value['scroll']),
    image: { width, height },
    capturedAt,
    source: value['source'] === 'fresh-page' ? 'fresh-page' : 'live-page',
    fonts: value['fonts'] === 'loaded' || value['fonts'] === 'loading' ? value['fonts'] : 'unknown',
    runningAnimations: finiteField(value['runningAnimations']),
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

/** An entry is all valid or preserved: a half-read one is never written back emptied. */
function frameOf(value: unknown): StoredFrame | null {
  if (!isRecord(value)) return null;
  const baselineRaw = value['baseline'];
  const baseline = baselineRaw === null || baselineRaw === undefined ? null : baselineOf(baselineRaw);
  if (baselineRaw !== null && baselineRaw !== undefined && baseline === null) return null;
  const comparisonsRaw = value['comparisons'];
  if (comparisonsRaw !== undefined && !Array.isArray(comparisonsRaw)) return null;
  const comparisons: StoredComparison[] = [];
  for (const raw of comparisonsRaw ?? []) {
    const parsed = comparisonOf(raw);
    if (parsed === null) return null;
    comparisons.push(parsed);
  }
  if (comparisons.length > 0 && (baseline === null || comparisons.some((comparison) => comparison.baselineId !== baseline.id))) return null;
  return { baseline, comparisons: comparisons.slice(0, MAX_COMPARISONS_PER_FRAME) };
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
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new VisualReviewStoreError('unreadable-evidence');
  }
  if (!isRecord(parsed) || typeof parsed['version'] !== 'number' || !isRecord(parsed['frames'])) throw new VisualReviewStoreError('unreadable-evidence');
  if (parsed['version'] > MANIFEST_VERSION) throw new VisualReviewStoreError('unsupported-evidence');
  if (parsed['version'] !== MANIFEST_VERSION) throw new VisualReviewStoreError('unreadable-evidence');
  const frames: Record<string, StoredFrame> = {};
  const preserved: Record<string, unknown> = {};
  for (const [frameId, value] of Object.entries(parsed['frames'])) {
    if (frameId === '') continue;
    const frame = frameOf(value);
    if (frame === null) preserved[frameId] = value;
    else frames[frameId] = frame;
  }
  return { version: 1, frames, preserved };
}

function manifestText(manifest: Manifest): string {
  return JSON.stringify({ version: MANIFEST_VERSION, frames: { ...manifest.preserved, ...manifest.frames } });
}

function writeManifest(cwd: string, manifest: Manifest): void {
  try {
    writes.writeFile(manifestPath(cwd), manifestText(manifest), { mode: 0o600 });
  } catch {
    throw new VisualReviewStoreError('write-failed');
  }
}

function writePng(cwd: string, frameId: string, name: string, png: Uint8Array): void {
  try {
    writes.writeFile(join(frameDir(cwd, frameId), name), Buffer.from(png), { mode: 0o600 });
  } catch {
    throw new VisualReviewStoreError('write-failed');
  }
}

/** Best effort, always after the commit: a file that stays behind is swept by the next write. */
function removePng(cwd: string, frameId: string, name: string | null): void {
  if (name === null || !IMAGE_FILE.test(name)) return;
  try {
    writes.removeFile(join(frameDir(cwd, frameId), name));
  } catch {
    // Left for the next transaction's sweep or the Project's removal.
  }
}

/** Every picture name the manifest still mentions for this Frame, invalid entries included, so a sweep cannot destroy recoverable evidence. */
function referencedNames(manifest: Manifest, frameId: string): Set<string> {
  const names = new Set<string>();
  const frame = manifest.frames[frameId];
  if (frame?.baseline) names.add(frame.baseline.png);
  for (const comparison of frame?.comparisons ?? []) {
    names.add(comparison.currentPng);
    if (comparison.diffPng !== null) names.add(comparison.diffPng);
  }
  const raw = manifest.preserved[frameId];
  if (raw !== undefined) {
    for (const match of JSON.stringify(raw).matchAll(/[a-z]+-[0-9a-f-]{36}\.png/g)) names.add(match[0]);
  }
  return names;
}

/**
 * Removes pictures left by an interrupted write. It runs before a new write, when no other
 * operation for this Frame can be in flight, and never removes a name the manifest mentions.
 */
function sweepUnreferenced(cwd: string, frameId: string, manifest: Manifest): void {
  const referenced = referencedNames(manifest, frameId);
  let entries: string[];
  try {
    entries = readdirSync(frameDir(cwd, frameId));
  } catch {
    return;
  }
  for (const name of entries) {
    if (!IMAGE_FILE.test(name) || referenced.has(name)) continue;
    try {
      writes.removeFile(join(frameDir(cwd, frameId), name));
    } catch {
      // Still there next time.
    }
  }
}

/**
 * An entry this build could not read is moved aside, never overwritten in place, and the pictures
 * it names are copied beside it: after this the frame's folder no longer references them, so a
 * later sweep may drop the originals, but the quarantined bundle keeps them for recovery.
 */
function quarantinePreserved(cwd: string, manifest: Manifest, frameId: string): void {
  const raw = manifest.preserved[frameId];
  if (raw === undefined) return;
  const bundle = join(rootFor(cwd), 'quarantine', `${frameKey(frameId)}-${String(Date.now())}-${randomUUID()}`);
  const staging = `${bundle}.tmp`;
  try {
    mkdirSync(staging, { recursive: true });
    writes.writeFile(join(staging, 'entry.json'), JSON.stringify(raw), { mode: 0o600 });
    for (const match of JSON.stringify(raw).matchAll(/[a-z]+-[0-9a-f-]{36}\.png/g)) {
      try {
        copyFileSync(join(frameDir(cwd, frameId), match[0]), join(staging, match[0]));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    renameSync(staging, bundle);
  } catch {
    rmSync(staging, { recursive: true, force: true });
    throw new VisualReviewStoreError('write-failed');
  }
  delete manifest.preserved[frameId];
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

function obsoleteFiles(frame: StoredFrame | null): string[] {
  if (frame === null) return [];
  return [
    frame.baseline?.png ?? null,
    ...frame.comparisons.flatMap((comparison) => [comparison.currentPng, comparison.diffPng]),
  ].filter((name): name is string => name !== null);
}

export function saveBaseline(cwd: string, frameId: string, png: Uint8Array, facts: VisualReviewCaptureFacts): void {
  assertWritable(cwd);
  const manifest = readManifest(cwd);
  sweepUnreferenced(cwd, frameId, manifest);
  const previous = manifest.frames[frameId] ?? null;
  quarantinePreserved(cwd, manifest, frameId);
  const id = randomUUID();
  const name = `baseline-${id}.png`;
  writePng(cwd, frameId, name, png);
  manifest.frames[frameId] = {
    baseline: { id, png: name, facts, savedAt: new Date().toISOString() },
    comparisons: [],
  };
  try {
    writeManifest(cwd, manifest);
  } catch (error) {
    removePng(cwd, frameId, name);
    throw error;
  }
  for (const obsolete of obsoleteFiles(previous)) removePng(cwd, frameId, obsolete);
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
  assertWritable(cwd);
  const manifest = readManifest(cwd);
  sweepUnreferenced(cwd, frameId, manifest);
  const frame = manifest.frames[frameId];
  if (frame?.baseline == null) throw new VisualReviewStoreError('unreadable-evidence');
  const id = randomUUID();
  const currentPng = `current-${id}.png`;
  const diffPng = input.diffPng === null ? null : `diff-${id}.png`;
  writePng(cwd, frameId, currentPng, input.currentPng);
  try {
    if (input.diffPng !== null && diffPng !== null) writePng(cwd, frameId, diffPng, input.diffPng);
  } catch (error) {
    removePng(cwd, frameId, currentPng);
    throw error;
  }
  const previous = frame.comparisons;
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
  try {
    writeManifest(cwd, manifest);
  } catch (error) {
    removePng(cwd, frameId, currentPng);
    removePng(cwd, frameId, diffPng);
    throw error;
  }
  for (const old of previous) {
    removePng(cwd, frameId, old.currentPng);
    removePng(cwd, frameId, old.diffPng);
  }
}

export function deleteBaseline(cwd: string, frameId: string): boolean {
  assertWritable(cwd);
  const manifest = readManifest(cwd);
  const frame = manifest.frames[frameId];
  if (frame?.baseline == null) return false;
  delete manifest.frames[frameId];
  writeManifest(cwd, manifest);
  for (const obsolete of obsoleteFiles(frame)) removePng(cwd, frameId, obsolete);
  return true;
}

/** Evidence for a Project that is being forgotten; a missing directory is the normal empty case. */
export function clearVisualReview(cwd: string): void {
  forgotten.add(workspaceHash(cwd));
  rmSync(rootFor(cwd), { recursive: true, force: true });
}

/** A Project that was removed and then reopened keeps its evidence writable again. */
export function reopenVisualReview(cwd: string): void {
  forgotten.delete(workspaceHash(cwd));
}

export function readVisualReviewImage(cwd: string, frameId: string, kind: VisualReviewImageKind, comparisonId?: string): ImageBytes | null {
  const manifest = readManifest(cwd);
  const frame = manifest.frames[frameId];
  if (frame === undefined) return null;
  let name: string | null = null;
  let expected: { width: number; height: number } | undefined;
  if (kind === 'baseline') {
    name = frame.baseline?.png ?? null;
    expected = frame.baseline?.facts.image;
  } else {
    const comparison = comparisonId === undefined
      ? frame.comparisons[0]
      : frame.comparisons.find((candidate) => candidate.id === comparisonId);
    name = comparison === undefined ? null : kind === 'current' ? comparison.currentPng : comparison.diffPng;
    expected = comparison?.facts.image;
  }
  if (name === null || !IMAGE_FILE.test(name)) return null;
  const path = join(frameDir(cwd, frameId), name);
  try {
    if (statSync(path).size > VISUAL_REVIEW_MAX_BYTES) return null;
    const bytes = readFileSync(path);
    const size = inspectPng(bytes);
    if (size === null) return null;
    // A picture whose own size disagrees with the metadata that describes it is not served as that evidence.
    if (expected !== undefined && (size.width !== expected.width || size.height !== expected.height)) return null;
    return { bytes, mediaType: 'image/png' };
  } catch {
    return null;
  }
}
