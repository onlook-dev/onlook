import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import type { VisualReviewCaptureFacts } from '@studio/events';
import { workspaceHash } from '../lib/canonical-path.js';
import { writeAtomicFile } from '../fs-atomic.js';
import {
  clearVisualReview,
  deleteBaseline,
  hasBaseline,
  readVisualReviewImage,
  reopenVisualReview,
  resetVisualReviewStoreForTesting,
  saveBaseline,
  saveComparison,
  setVisualReviewWritesForTesting,
  VisualReviewStoreError,
  visualReviewStateOf,
} from './store.js';

const savedStateRoot = process.env['STUDIO_STATE_ROOT'];
let root: string;
let cwd: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'visual-review-store-'));
  process.env['STUDIO_STATE_ROOT'] = root;
  cwd = join(root, 'project');
  resetVisualReviewStoreForTesting();
});

afterEach(() => {
  resetVisualReviewStoreForTesting();
  if (savedStateRoot === undefined) delete process.env['STUDIO_STATE_ROOT'];
  else process.env['STUDIO_STATE_ROOT'] = savedStateRoot;
  rmSync(root, { recursive: true, force: true });
});

/** Injects one failure into the store's writes; everything else still writes for real. */
function failWrites(match: (path: string) => boolean, on: 'write' | 'remove' = 'write'): void {
  setVisualReviewWritesForTesting(on === 'write'
    ? { writeFile: (path, data, options) => { if (match(path)) throw new Error('injected write failure'); writeAtomicFile(path, data, options); } }
    : { removeFile: (path) => { if (match(path)) throw new Error('injected remove failure'); rmSync(path, { force: true }); } });
}

function frameDirOf(): string {
  const projectRoot = join(root, 'visual-review', workspaceHash(cwd));
  return join(projectRoot, readdirSync(projectRoot).find((entry) => entry !== 'manifest.json' && entry !== 'quarantine') ?? '');
}

function files(): string[] {
  try { return readdirSync(frameDirOf()).sort(); } catch { return []; }
}

function png(width = 8, height = 6, color: readonly [number, number, number] = [255, 0, 0]): Uint8Array {
  const pngImage = new PNG({ width, height });
  for (let index = 0; index < width * height; index += 1) {
    pngImage.data[index * 4] = color[0];
    pngImage.data[index * 4 + 1] = color[1];
    pngImage.data[index * 4 + 2] = color[2];
    pngImage.data[index * 4 + 3] = 255;
  }
  return new Uint8Array(PNG.sync.write(pngImage));
}

function facts(overrides: Partial<VisualReviewCaptureFacts> = {}): VisualReviewCaptureFacts {
  return {
    frameId: 'frame-1',
    frameName: 'Home',
    url: 'http://localhost:3000/',
    title: 'Home',
    viewport: { width: 8, height: 6, devicePixelRatio: 1 },
    scroll: { x: 0, y: 0 },
    image: { width: 8, height: 6 },
    capturedAt: '2026-12-10T10:00:00.000Z',
    source: 'live-page',
    fonts: 'loaded',
    runningAnimations: 0,
    layout: { viewportWidth: 8, viewportHeight: 6, documentWidth: 8, documentHeight: 6, horizontalOverflow: 0, elementsPastViewport: 0, clippedElements: 0, scrollableElements: 0, clippedText: 0, inspectedElements: 0, complete: true },
    ...overrides,
  };
}

function manifestPath(): string {
  return join(root, 'visual-review', workspaceHash(cwd), 'manifest.json');
}

describe('the Visual Review store', () => {
  it('answers an empty state for a Frame never reviewed', () => {
    expect(visualReviewStateOf(cwd, 'frame-1')).toEqual({ frameId: 'frame-1', baseline: null, latest: null, busy: false });
    expect(hasBaseline(cwd, 'frame-1')).toBe(false);
  });

  it('keeps a baseline and reads its bytes back exactly', () => {
    const bytes = png();
    saveBaseline(cwd, 'frame-1', bytes, facts());
    const state = visualReviewStateOf(cwd, 'frame-1');
    expect(state.baseline?.facts.url).toBe('http://localhost:3000/');
    expect(hasBaseline(cwd, 'frame-1')).toBe(true);
    const read = readVisualReviewImage(cwd, 'frame-1', 'baseline');
    expect(read?.mediaType).toBe('image/png');
    expect(Buffer.from(read?.bytes ?? new Uint8Array()).equals(Buffer.from(bytes))).toBe(true);
  });

  it('replaces a baseline and drops the comparisons made against the old one', () => {
    saveBaseline(cwd, 'frame-1', png(), facts());
    saveComparison(cwd, 'frame-1', { facts: facts(), baselineFacts: facts(), currentPng: png(), diffPng: png(), metrics: null, warnings: [], incompatible: null });
    const old = readVisualReviewImage(cwd, 'frame-1', 'baseline');
    saveBaseline(cwd, 'frame-1', png(9, 7), facts({ image: { width: 9, height: 7 } }));
    expect(visualReviewStateOf(cwd, 'frame-1').latest).toBeNull();
    const fresh = readVisualReviewImage(cwd, 'frame-1', 'baseline');
    expect(Buffer.from(fresh?.bytes ?? new Uint8Array()).equals(Buffer.from(old?.bytes ?? new Uint8Array()))).toBe(false);
  });

  it('keeps one comparison per Frame and prunes the previous one', () => {
    saveBaseline(cwd, 'frame-1', png(), facts());
    saveComparison(cwd, 'frame-1', { facts: facts(), baselineFacts: facts(), currentPng: png(), diffPng: png(), metrics: { totalPixels: 48, changedPixels: 1, percentChanged: 2.08, antialiasedPixels: 0, regions: [], regionsTruncated: false }, warnings: [], incompatible: null });
    const first = visualReviewStateOf(cwd, 'frame-1').latest;
    expect(first?.metrics?.changedPixels).toBe(1);
    saveComparison(cwd, 'frame-1', { facts: facts(), baselineFacts: facts(), currentPng: png(), diffPng: png(), metrics: { totalPixels: 48, changedPixels: 2, percentChanged: 4.17, antialiasedPixels: 0, regions: [], regionsTruncated: false }, warnings: ['fonts-loading'], incompatible: null });
    const second = visualReviewStateOf(cwd, 'frame-1').latest;
    expect(second?.id).not.toBe(first?.id);
    expect(second?.metrics?.changedPixels).toBe(2);
    expect(second?.warnings).toEqual(['fonts-loading']);
    expect(readVisualReviewImage(cwd, 'frame-1', 'diff', first?.id)).toBeNull();
  });

  it('refuses a comparison with no baseline', () => {
    expect(() => saveComparison(cwd, 'frame-1', { facts: facts(), baselineFacts: facts(), currentPng: png(), diffPng: null, metrics: null, warnings: [], incompatible: null }))
      .toThrow(VisualReviewStoreError);
  });

  it('deletes a baseline with its evidence', () => {
    saveBaseline(cwd, 'frame-1', png(), facts());
    saveComparison(cwd, 'frame-1', { facts: facts(), baselineFacts: facts(), currentPng: png(), diffPng: png(), metrics: null, warnings: [], incompatible: null });
    expect(deleteBaseline(cwd, 'frame-1')).toBe(true);
    expect(visualReviewStateOf(cwd, 'frame-1').baseline).toBeNull();
    expect(readVisualReviewImage(cwd, 'frame-1', 'baseline')).toBeNull();
    expect(readVisualReviewImage(cwd, 'frame-1', 'current')).toBeNull();
    expect(deleteBaseline(cwd, 'frame-1')).toBe(false);
  });

  it('keeps a layout measurement round trip, and refuses a partial one as unknown rather than zero', () => {
    const layout = { viewportWidth: 400, viewportHeight: 300, documentWidth: 900, documentHeight: 300, horizontalOverflow: 500, elementsPastViewport: 2, clippedElements: 1, scrollableElements: 3, clippedText: 1, inspectedElements: 40, complete: true };
    saveBaseline(cwd, 'frame-1', png(), facts({ layout }));
    expect(visualReviewStateOf(cwd, 'frame-1').baseline?.facts.layout).toEqual(layout);
    saveBaseline(cwd, 'frame-1', png(), facts({ layout: { ...layout, horizontalOverflow: -5, elementsPastViewport: Number.NaN } }));
    expect(visualReviewStateOf(cwd, 'frame-1').baseline?.facts.layout ?? null).toBeNull();
  });

  it('keeps different Projects apart', () => {
    const other = join(root, 'other-project');
    saveBaseline(cwd, 'frame-1', png(), facts());
    expect(hasBaseline(other, 'frame-1')).toBe(false);
    expect(readVisualReviewImage(other, 'frame-1', 'baseline')).toBeNull();
  });

  it('reports a corrupt manifest and keeps its bytes', () => {
    saveBaseline(cwd, 'frame-1', png(), facts());
    const before = readFileSync(manifestPath());
    writeFileSync(manifestPath(), '{ not json');
    expect(() => visualReviewStateOf(cwd, 'frame-1')).toThrow(VisualReviewStoreError);
    expect(readFileSync(manifestPath(), 'utf8')).toBe('{ not json');
    expect(before.length).toBeGreaterThan(0);
  });

  it('drops a manifest entry whose file name leaves the Frame folder', () => {
    saveBaseline(cwd, 'frame-1', png(), facts());
    const manifest = JSON.parse(readFileSync(manifestPath(), 'utf8')) as { frames: Record<string, { baseline: { png: string } }> };
    const frame = manifest.frames['frame-1'];
    if (frame !== undefined) frame.baseline.png = '../../../escape.png';
    writeFileSync(manifestPath(), JSON.stringify(manifest));
    expect(visualReviewStateOf(cwd, 'frame-1').baseline).toBeNull();
    expect(readVisualReviewImage(cwd, 'frame-1', 'baseline')).toBeNull();
  });

  it('refuses a stored file that is not a PNG', () => {
    saveBaseline(cwd, 'frame-1', png(), facts());
    const manifest = JSON.parse(readFileSync(manifestPath(), 'utf8')) as { frames: Record<string, { baseline: { png: string } }> };
    const name = manifest.frames['frame-1']?.baseline.png ?? '';
    const projectRoot = join(root, 'visual-review', workspaceHash(cwd));
    const frameDir = readdirSync(projectRoot, { withFileTypes: true }).find((entry) => entry.isDirectory())?.name ?? '';
    writeFileSync(join(projectRoot, frameDir, name), 'not a png');
    expect(readVisualReviewImage(cwd, 'frame-1', 'baseline')).toBeNull();
  });

  it('clears everything for a forgotten Project', () => {
    saveBaseline(cwd, 'frame-1', png(), facts());
    clearVisualReview(cwd);
    expect(existsSync(join(root, 'visual-review', workspaceHash(cwd)))).toBe(false);
    expect(visualReviewStateOf(cwd, 'frame-1').baseline).toBeNull();
  });
});


describe('the evidence transaction', () => {
  const comparison = () => saveComparison(cwd, 'frame-1', {
    facts: facts(), baselineFacts: facts(), currentPng: png(9, 7), diffPng: png(10, 8), metrics: null, warnings: [], incompatible: null,
  });

  it('keeps the old baseline and comparison when the replacement manifest cannot be written', () => {
    saveBaseline(cwd, 'frame-1', png(), facts());
    comparison();
    const baselineBefore = readVisualReviewImage(cwd, 'frame-1', 'baseline');
    const currentBefore = readVisualReviewImage(cwd, 'frame-1', 'current');
    failWrites((path) => path.endsWith('manifest.json'));
    expect(() => saveBaseline(cwd, 'frame-1', png(9, 7), facts())).toThrow(VisualReviewStoreError);
    expect(Buffer.from(readVisualReviewImage(cwd, 'frame-1', 'baseline')?.bytes ?? [])).toEqual(Buffer.from(baselineBefore?.bytes ?? []));
    expect(Buffer.from(readVisualReviewImage(cwd, 'frame-1', 'current')?.bytes ?? [])).toEqual(Buffer.from(currentBefore?.bytes ?? []));
    // The picture the failed write made is not left behind.
    expect(files().filter((name) => name.startsWith('baseline-'))).toHaveLength(1);
  });

  it('keeps the old baseline when the new picture cannot be written', () => {
    saveBaseline(cwd, 'frame-1', png(), facts());
    const before = readVisualReviewImage(cwd, 'frame-1', 'baseline');
    failWrites((path) => path.endsWith('.png'));
    expect(() => saveBaseline(cwd, 'frame-1', png(9, 7), facts())).toThrow(VisualReviewStoreError);
    expect(Buffer.from(readVisualReviewImage(cwd, 'frame-1', 'baseline')?.bytes ?? [])).toEqual(Buffer.from(before?.bytes ?? []));
  });

  it('keeps the old comparison and writes no half of a new one when its second picture fails', () => {
    saveBaseline(cwd, 'frame-1', png(), facts());
    comparison();
    const before = readVisualReviewImage(cwd, 'frame-1', 'diff');
    failWrites((path) => path.includes('diff-'));
    expect(() => saveComparison(cwd, 'frame-1', { facts: facts(), baselineFacts: facts(), currentPng: png(11, 9), diffPng: png(12, 10), metrics: null, warnings: [], incompatible: null })).toThrow(VisualReviewStoreError);
    expect(Buffer.from(readVisualReviewImage(cwd, 'frame-1', 'diff')?.bytes ?? [])).toEqual(Buffer.from(before?.bytes ?? []));
    // The current picture that was written first is gone again.
    expect(files().filter((name) => name.startsWith('current-'))).toHaveLength(1);
  });

  it('keeps the baseline when deleting it cannot be committed', () => {
    saveBaseline(cwd, 'frame-1', png(), facts());
    failWrites((path) => path.endsWith('manifest.json'));
    expect(() => deleteBaseline(cwd, 'frame-1')).toThrow(VisualReviewStoreError);
    expect(readVisualReviewImage(cwd, 'frame-1', 'baseline')).not.toBeNull();
  });

  it('keeps committed evidence when an obsolete file cannot be removed', () => {
    saveBaseline(cwd, 'frame-1', png(), facts());
    failWrites((path) => path.endsWith('.png'), 'remove');
    expect(() => saveBaseline(cwd, 'frame-1', png(9, 7), facts({ image: { width: 9, height: 7 } }))).not.toThrow();
    expect(readVisualReviewImage(cwd, 'frame-1', 'baseline')).not.toBeNull();
    // Two baseline pictures are on disk now; the next successful write sweeps the unreferenced one.
    expect(files().filter((name) => name.startsWith('baseline-'))).toHaveLength(2);
    setVisualReviewWritesForTesting();
    saveBaseline(cwd, 'frame-1', png(10, 8), facts({ image: { width: 10, height: 8 } }));
    expect(files().filter((name) => name.startsWith('baseline-'))).toHaveLength(1);
  });

  it('sweeps a picture left by an interrupted write before writing again', () => {
    saveBaseline(cwd, 'frame-1', png(), facts());
    const orphan = `baseline-${crypto.randomUUID()}.png`;
    writeFileSync(join(frameDirOf(), orphan), png());
    saveBaseline(cwd, 'frame-1', png(9, 7), facts({ image: { width: 9, height: 7 } }));
    expect(files()).not.toContain(orphan);
  });

  it('keeps unrelated Frames when two are saved one after the other', () => {
    saveBaseline(cwd, 'frame-1', png(), facts());
    saveBaseline(cwd, 'frame-2', png(), facts({ frameId: 'frame-2' }));
    expect(visualReviewStateOf(cwd, 'frame-1').baseline).not.toBeNull();
    expect(visualReviewStateOf(cwd, 'frame-2').baseline).not.toBeNull();
  });

  it('refuses to recreate evidence for a Project that was removed, until it is reopened', () => {
    saveBaseline(cwd, 'frame-1', png(), facts());
    clearVisualReview(cwd);
    expect(() => saveBaseline(cwd, 'frame-1', png(), facts())).toThrow(VisualReviewStoreError);
    reopenVisualReview(cwd);
    saveBaseline(cwd, 'frame-1', png(), facts());
    expect(visualReviewStateOf(cwd, 'frame-1').baseline).not.toBeNull();
  });
});

describe('evidence validation and recovery', () => {
  it('names a manifest from a newer build instead of discarding it', () => {
    saveBaseline(cwd, 'frame-1', png(), facts());
    writeFileSync(manifestPath(), JSON.stringify({ version: 2, frames: {} }));
    try {
      visualReviewStateOf(cwd, 'frame-1');
      throw new Error('expected a refusal');
    } catch (error) {
      expect((error as VisualReviewStoreError).problem).toBe('unsupported-evidence');
    }
    expect(readFileSync(manifestPath(), 'utf8')).toBe(JSON.stringify({ version: 2, frames: {} }));
  });

  it('keeps an unreadable entry verbatim when another Frame is written', () => {
    saveBaseline(cwd, 'frame-1', png(), facts());
    const manifest = JSON.parse(readFileSync(manifestPath(), 'utf8')) as { frames: Record<string, unknown> };
    const broken = { baseline: { id: 'x', png: '../../escape.png', facts: {}, savedAt: 'now' }, comparisons: [] };
    manifest.frames['frame-broken'] = broken;
    writeFileSync(manifestPath(), JSON.stringify(manifest));
    saveBaseline(cwd, 'frame-2', png(), facts({ frameId: 'frame-2' }));
    const after = JSON.parse(readFileSync(manifestPath(), 'utf8')) as { frames: Record<string, unknown> };
    expect(after.frames['frame-broken']).toEqual(broken);
    expect(visualReviewStateOf(cwd, 'frame-broken').baseline).toBeNull();
  });

  it('moves an unreadable entry aside instead of overwriting it', () => {
    const manifest = { version: 1, frames: { 'frame-broken': { baseline: 'nonsense' } } };
    mkdirSync(join(root, 'visual-review', workspaceHash(cwd)), { recursive: true });
    writeFileSync(manifestPath(), JSON.stringify(manifest));
    saveBaseline(cwd, 'frame-broken', png(), facts());
    expect(visualReviewStateOf(cwd, 'frame-broken').baseline).not.toBeNull();
    const quarantine = readdirSync(join(root, 'visual-review', workspaceHash(cwd), 'quarantine'));
    expect(quarantine).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(root, 'visual-review', workspaceHash(cwd), 'quarantine', quarantine[0]!, 'entry.json'), 'utf8'))).toEqual({ baseline: 'nonsense' });
  });

  it('keeps a quarantined entry\'s pictures through later sweeps, replacements and a restart', () => {
    saveBaseline(cwd, 'frame-1', png(), facts());
    const manifest = JSON.parse(readFileSync(manifestPath(), 'utf8')) as { frames: Record<string, { baseline: { png: string } }> };
    const picture = manifest.frames['frame-1']!.baseline.png;
    // A comparison list that is not a list makes the whole entry unreadable while it still names its picture.
    manifest.frames['frame-1'] = { ...manifest.frames['frame-1']!, comparisons: 'nonsense' } as never;
    writeFileSync(manifestPath(), JSON.stringify(manifest));

    saveBaseline(cwd, 'frame-1', png(9, 7), facts({ image: { width: 9, height: 7 } }));
    const quarantine = join(root, 'visual-review', workspaceHash(cwd), 'quarantine');
    const bundle = readdirSync(quarantine)[0]!;
    expect(readdirSync(join(quarantine, bundle)).sort()).toEqual(['entry.json', picture].sort());

    // Another replacement sweeps the frame folder, not the bundle; a fresh store reads the same files.
    saveBaseline(cwd, 'frame-1', png(10, 8), facts({ image: { width: 10, height: 8 } }));
    resetVisualReviewStoreForTesting();
    expect(readdirSync(join(quarantine, bundle)).sort()).toEqual(['entry.json', picture].sort());
    expect(readdirSync(quarantine)).toHaveLength(1);
  });

  it('refuses to overwrite an unreadable entry when it cannot be quarantined', () => {
    mkdirSync(join(root, 'visual-review', workspaceHash(cwd)), { recursive: true });
    const broken = { baseline: { id: 'x', png: '../../escape.png', facts: {}, savedAt: 'now' }, comparisons: [] };
    writeFileSync(manifestPath(), JSON.stringify({ version: 1, frames: { 'frame-broken': broken } }));
    failWrites((path) => path.includes('quarantine') || path.endsWith('entry.json'));
    expect(() => saveBaseline(cwd, 'frame-broken', png(), facts())).toThrow(VisualReviewStoreError);
    const after = JSON.parse(readFileSync(manifestPath(), 'utf8')) as { frames: Record<string, unknown> };
    expect(after.frames['frame-broken']).toEqual(broken);
  });

  it('treats a comparison that names another baseline as invalid', () => {
    saveBaseline(cwd, 'frame-1', png(), facts());
    saveComparison(cwd, 'frame-1', { facts: facts(), baselineFacts: facts(), currentPng: png(), diffPng: png(), metrics: null, warnings: [], incompatible: null });
    const manifest = JSON.parse(readFileSync(manifestPath(), 'utf8')) as { frames: Record<string, { comparisons: { baselineId: string }[] }> };
    manifest.frames['frame-1']!.comparisons[0]!.baselineId = 'someone-else';
    writeFileSync(manifestPath(), JSON.stringify(manifest));
    const state = visualReviewStateOf(cwd, 'frame-1');
    expect(state.baseline).toBeNull();
    expect(state.latest).toBeNull();
  });

  it('refuses a picture whose size disagrees with the metadata that describes it', () => {
    saveBaseline(cwd, 'frame-1', png(8, 6), facts({ image: { width: 8, height: 6 } }));
    expect(readVisualReviewImage(cwd, 'frame-1', 'baseline')).not.toBeNull();
    saveBaseline(cwd, 'frame-1', png(8, 6), facts({ image: { width: 800, height: 600 } }));
    expect(readVisualReviewImage(cwd, 'frame-1', 'baseline')).toBeNull();
  });
});
