/**
 * Pure comparison of two PNG captures: decode, perceptual diff, changed-region grouping.
 * Runs in a worker thread (see `compare-worker.ts`), so it may spend whole milliseconds here.
 */

import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';
import type { VisualReviewMetrics, VisualReviewRegion } from '@studio/events';
import { inspectPng } from './png.js';

const COMPARE_THRESHOLD = 0.1;

/** Pixels this close to a changed one join its region, so a moved glyph is one region, not forty. */
export const REGION_GAP = 3;

/** Stored regions per comparison. The metrics still count every changed pixel. */
export const MAX_REGIONS = 50;

export type CompareReason = 'unreadable-image' | 'size-mismatch' | 'cancelled';

export type CompareOutcome =
  | { ok: true; diffPng: Uint8Array; metrics: VisualReviewMetrics }
  | { ok: false; reason: CompareReason };

/** Checked between bounded stages, so a cancelled comparison stops at the next one rather than finishing unseen. */
export type ShouldStop = () => boolean;

interface Decoded {
  width: number;
  height: number;
  data: Buffer;
}

function decode(bytes: Uint8Array): Decoded | null {
  if (inspectPng(bytes) === null) return null;
  try {
    const png = PNG.sync.read(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    if (png.width < 1 || png.height < 1 || png.data.length !== png.width * png.height * 4) return null;
    return { width: png.width, height: png.height, data: png.data };
  } catch {
    return null;
  }
}

/** The diff colors this module chooses, read back to tell changed, antialiased and unchanged pixels apart. */
const DIFF_COLOR: readonly [number, number, number] = [255, 0, 0];
const ALT_COLOR: readonly [number, number, number] = [0, 120, 255];
const AA_COLOR: readonly [number, number, number] = [255, 255, 0];

/**
 * pixelmatch paints its answer: changed pixels in the diff colors, antialiased ones in the AA
 * color, and everything unchanged as grayscale. One pass therefore yields the mask and the
 * antialiased count too, instead of two more passes over the whole image.
 */
function readDiff(output: Uint8Array, pixels: number): { mask: Uint8Array; antialiasedPixels: number } {
  const mask = new Uint8Array(pixels);
  let antialiasedPixels = 0;
  for (let index = 0; index < pixels; index += 1) {
    const at = index * 4;
    const r = output[at];
    const g = output[at + 1];
    const b = output[at + 2];
    if (r === AA_COLOR[0] && g === AA_COLOR[1] && b === AA_COLOR[2]) {
      antialiasedPixels += 1;
    } else if (r !== g || g !== b) {
      mask[index] = 1;
    }
  }
  return { mask, antialiasedPixels };
}

/** Whether any 1 in `src` is within `radius` pixels, separable so each pass is linear. */
function dilate(src: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  const rows = new Uint8Array(src.length);
  for (let y = 0; y < height; y += 1) {
    const start = y * width;
    let run = 0;
    for (let x = 0; x <= Math.min(radius, width - 1); x += 1) run += src[start + x] ?? 0;
    for (let x = 0; x < width; x += 1) {
      if (run > 0) rows[start + x] = 1;
      const leaving = x - radius;
      if (leaving >= 0) run -= src[start + leaving] ?? 0;
      const entering = x + radius + 1;
      if (entering < width) run += src[start + entering] ?? 0;
    }
  }
  const out = new Uint8Array(src.length);
  for (let x = 0; x < width; x += 1) {
    let run = 0;
    for (let y = 0; y <= Math.min(radius, height - 1); y += 1) run += rows[y * width + x] ?? 0;
    for (let y = 0; y < height; y += 1) {
      if (run > 0) out[y * width + x] = 1;
      const leaving = y - radius;
      if (leaving >= 0) run -= rows[leaving * width + x] ?? 0;
      const entering = y + radius + 1;
      if (entering < height) run += rows[entering * width + x] ?? 0;
    }
  }
  return out;
}

/** A total order, best first: more changed pixels, then higher on the page, then further left, then larger. */
function rank(a: VisualReviewRegion, b: VisualReviewRegion): number {
  if (a.changedPixels !== b.changedPixels) return b.changedPixels - a.changedPixels;
  if (a.y !== b.y) return a.y - b.y;
  if (a.x !== b.x) return a.x - b.x;
  if (a.width !== b.width) return b.width - a.width;
  return b.height - a.height;
}

/** A min-heap whose root is the worst region kept, so a better one can replace it. */
class WorstFirst {
  private readonly items: VisualReviewRegion[] = [];
  private readonly capacity: number;
  private evicted = false;

  constructor(capacity: number) {
    this.capacity = capacity;
  }

  /** True once any region was left out, whether it was refused or pushed out by a better one. */
  get dropped(): boolean {
    return this.evicted;
  }

  private worse(a: VisualReviewRegion, b: VisualReviewRegion): boolean {
    return rank(a, b) > 0;
  }

  offer(region: VisualReviewRegion): void {
    if (this.items.length < this.capacity) {
      this.items.push(region);
      this.up(this.items.length - 1);
      return;
    }
    const root = this.items[0];
    if (root === undefined || rank(region, root) >= 0) {
      this.evicted = true;
      return;
    }
    this.items[0] = region;
    this.evicted = true;
    this.down(0);
  }

  sorted(): VisualReviewRegion[] {
    return [...this.items].sort(rank);
  }

  private up(start: number): void {
    let index = start;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      const child = this.items[index];
      const above = this.items[parent];
      if (child === undefined || above === undefined || !this.worse(child, above)) return;
      this.items[index] = above;
      this.items[parent] = child;
      index = parent;
    }
  }

  private down(start: number): void {
    let index = start;
    for (;;) {
      const left = index * 2 + 1;
      const right = left + 1;
      let worst = index;
      for (const candidate of [left, right]) {
        const held = this.items[candidate];
        const current = this.items[worst];
        if (held !== undefined && current !== undefined && this.worse(held, current)) worst = candidate;
      }
      if (worst === index) return;
      const held = this.items[index];
      this.items[index] = this.items[worst] as VisualReviewRegion;
      if (held !== undefined) this.items[worst] = held;
      index = worst;
    }
  }
}

/**
 * Groups changed pixels that sit near each other into boxes, keeping the most significant ones
 * across the whole image. The flood fill runs on the dilated mask, while each region counts only
 * real changed pixels it contains. Memory is bounded by the mask plus `limit` boxes.
 */
export function groupRegions(mask: Uint8Array, width: number, height: number, limit = MAX_REGIONS): { regions: VisualReviewRegion[]; truncated: boolean } {
  const joined = dilate(mask, width, height, REGION_GAP);
  const seen = new Uint8Array(joined.length);
  // Grown as the flood fill needs it: one component's frontier is small, and a whole-image stack is megabytes.
  let stack = new Uint32Array(4096);
  const kept = new WorstFirst(Math.max(1, limit));
  let truncated = false;
  for (let start = 0; start < joined.length; start += 1) {
    if (joined[start] !== 1 || seen[start] !== 0) continue;
    let top = 0;
    stack[top++] = start;
    seen[start] = 1;
    let minX = width;
    let minY = height;
    let maxX = 0;
    let maxY = 0;
    let changed = 0;
    while (top > 0) {
      const index = stack[--top] ?? 0;
      const x = index % width;
      const y = (index / width) | 0;
      if (mask[index] === 1) {
        changed += 1;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
      const neighbours = [
        x > 0 ? index - 1 : -1,
        x + 1 < width ? index + 1 : -1,
        y > 0 ? index - width : -1,
        y + 1 < height ? index + width : -1,
      ];
      for (const next of neighbours) {
        if (next < 0 || joined[next] !== 1 || seen[next] === 1) continue;
        seen[next] = 1;
        if (top === stack.length) {
          const grown = new Uint32Array(Math.min(stack.length * 2, joined.length));
          grown.set(stack);
          stack = grown;
        }
        stack[top++] = next;
      }
    }
    if (changed === 0) continue;
    kept.offer({ x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1, changedPixels: changed });
    truncated = kept.dropped;
  }
  return { regions: kept.sorted(), truncated };
}

export function comparePngs(baselineBytes: Uint8Array, currentBytes: Uint8Array, shouldStop?: ShouldStop): CompareOutcome {
  const stopped = (): boolean => shouldStop?.() === true;
  if (stopped()) return { ok: false, reason: 'cancelled' };
  const baseline = decode(baselineBytes);
  const current = decode(currentBytes);
  if (baseline === null || current === null) return { ok: false, reason: 'unreadable-image' };
  if (baseline.width !== current.width || baseline.height !== current.height) return { ok: false, reason: 'size-mismatch' };
  const { width, height } = baseline;
  const pixels = width * height;

  try {
    if (stopped()) return { ok: false, reason: 'cancelled' };
    const visual = new Uint8Array(pixels * 4);
    const changedPixels = pixelmatch(baseline.data, current.data, visual, width, height, {
      threshold: COMPARE_THRESHOLD,
      includeAA: false,
      alpha: 0.35,
      diffColor: [...DIFF_COLOR],
      diffColorAlt: [...ALT_COLOR],
      aaColor: [...AA_COLOR],
    });
    if (stopped()) return { ok: false, reason: 'cancelled' };
    const { mask, antialiasedPixels } = readDiff(visual, pixels);
    const { regions, truncated } = groupRegions(mask, width, height);

    if (stopped()) return { ok: false, reason: 'cancelled' };
    const diffImage = new PNG({ width, height });
    diffImage.data = Buffer.from(visual.buffer, visual.byteOffset, visual.byteLength);
    const diffPng = new Uint8Array(PNG.sync.write(diffImage));

    return {
      ok: true,
      diffPng,
      metrics: {
        totalPixels: pixels,
        changedPixels,
        percentChanged: pixels === 0 ? 0 : Math.round((changedPixels / pixels) * 10000) / 100,
        antialiasedPixels,
        regions,
        regionsTruncated: truncated,
      },
    };
  } catch {
    return { ok: false, reason: 'unreadable-image' };
  }
}
