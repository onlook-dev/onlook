import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import type { VisualReviewCaptureFacts } from '@studio/events';
import { workspaceHash } from '../lib/canonical-path.js';
import {
  clearVisualReview,
  deleteBaseline,
  hasBaseline,
  readVisualReviewImage,
  saveBaseline,
  saveComparison,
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
});

afterEach(() => {
  if (savedStateRoot === undefined) delete process.env['STUDIO_STATE_ROOT'];
  else process.env['STUDIO_STATE_ROOT'] = savedStateRoot;
  rmSync(root, { recursive: true, force: true });
});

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
    layout: { viewportWidth: 8, viewportHeight: 6, documentWidth: 8, documentHeight: 6, horizontalOverflow: 0, elementsPastViewport: 0, clippedElements: 0, clippedText: 0 },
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

  it('keeps a layout measurement round trip and refuses impossible numbers', () => {
    const layout = { viewportWidth: 400, viewportHeight: 300, documentWidth: 900, documentHeight: 300, horizontalOverflow: 500, elementsPastViewport: 2, clippedElements: 1, clippedText: 1 };
    saveBaseline(cwd, 'frame-1', png(), facts({ layout }));
    expect(visualReviewStateOf(cwd, 'frame-1').baseline?.facts.layout).toEqual(layout);
    saveBaseline(cwd, 'frame-1', png(), facts({ layout: { ...layout, horizontalOverflow: -5, elementsPastViewport: Number.NaN } }));
    const kept = visualReviewStateOf(cwd, 'frame-1').baseline?.facts.layout;
    expect(kept?.horizontalOverflow).toBe(0);
    expect(kept?.elementsPastViewport).toBe(0);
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
