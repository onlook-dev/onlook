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

export type CompareReason = 'unreadable-image' | 'size-mismatch';

export type CompareOutcome =
  | { ok: true; diffPng: Uint8Array; metrics: VisualReviewMetrics }
  | { ok: false; reason: CompareReason };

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

/** One byte per pixel: 1 where the RGBA diff mask is opaque. */
function maskOf(rgba: Uint8Array, pixels: number): Uint8Array {
  const mask = new Uint8Array(pixels);
  for (let index = 0; index < pixels; index += 1) {
    if (rgba[index * 4 + 3] !== 0) mask[index] = 1;
  }
  return mask;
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

/**
 * Groups changed pixels that sit near each other into boxes, largest first. The flood fill runs on
 * the dilated mask, while each region counts only real changed pixels it contains.
 */
export function groupRegions(mask: Uint8Array, width: number, height: number, limit = MAX_REGIONS): { regions: VisualReviewRegion[]; truncated: boolean } {
  const joined = dilate(mask, width, height, REGION_GAP);
  const seen = new Uint8Array(joined.length);
  const stack = new Int32Array(joined.length);
  const regions: VisualReviewRegion[] = [];
  let truncated = false;
  for (let start = 0; start < joined.length; start += 1) {
    if (joined[start] !== 1 || seen[start] !== 0) continue;
    if (regions.length >= limit) {
      truncated = true;
      break;
    }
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
        stack[top++] = next;
      }
    }
    if (changed === 0) continue;
    regions.push({ x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1, changedPixels: changed });
  }
  regions.sort((a, b) => b.changedPixels - a.changedPixels);
  return { regions: regions.slice(0, limit), truncated };
}

export function comparePngs(baselineBytes: Uint8Array, currentBytes: Uint8Array): CompareOutcome {
  const baseline = decode(baselineBytes);
  const current = decode(currentBytes);
  if (baseline === null || current === null) return { ok: false, reason: 'unreadable-image' };
  if (baseline.width !== current.width || baseline.height !== current.height) return { ok: false, reason: 'size-mismatch' };
  const { width, height } = baseline;
  const pixels = width * height;

  try {
    const visual = new Uint8Array(pixels * 4);
    const changedPixels = pixelmatch(baseline.data, current.data, visual, width, height, {
      threshold: COMPARE_THRESHOLD,
      includeAA: false,
      alpha: 0.35,
      diffColor: [255, 0, 0],
      diffColorAlt: [0, 120, 255],
      aaColor: [255, 255, 0],
    });
    const diffImage = new PNG({ width, height });
    diffImage.data = Buffer.from(visual.buffer, visual.byteOffset, visual.byteLength);
    const diffPng = new Uint8Array(PNG.sync.write(diffImage));

    const maskRgba = new Uint8Array(pixels * 4);
    pixelmatch(baseline.data, current.data, maskRgba, width, height, {
      threshold: COMPARE_THRESHOLD,
      includeAA: false,
      diffMask: true,
    });
    const { regions, truncated } = groupRegions(maskOf(maskRgba, pixels), width, height);

    const withAA = pixelmatch(baseline.data, current.data, null, width, height, {
      threshold: COMPARE_THRESHOLD,
      includeAA: true,
    });

    return {
      ok: true,
      diffPng,
      metrics: {
        totalPixels: pixels,
        changedPixels,
        percentChanged: pixels === 0 ? 0 : Math.round((changedPixels / pixels) * 10000) / 100,
        antialiasedPixels: Math.max(0, withAA - changedPixels),
        regions,
        regionsTruncated: truncated,
      },
    };
  } catch {
    return { ok: false, reason: 'unreadable-image' };
  }
}
