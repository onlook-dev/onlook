import { describe, expect, it } from 'bun:test';
import { PNG } from 'pngjs';
import { comparePngs, groupRegions, MAX_REGIONS, REGION_GAP } from './compare.js';

type Rgba = readonly [number, number, number, number];

const WHITE: Rgba = [255, 255, 255, 255];
const BLACK: Rgba = [0, 0, 0, 255];

function image(width: number, height: number, paint: (x: number, y: number) => Rgba): Uint8Array {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 4;
      const [r, g, b, a] = paint(x, y);
      png.data[at] = r;
      png.data[at + 1] = g;
      png.data[at + 2] = b;
      png.data[at + 3] = a;
    }
  }
  return new Uint8Array(PNG.sync.write(png));
}

const inside = (x: number, y: number, box: { x: number; y: number; width: number; height: number }): boolean =>
  x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height;

const block = (box: { x: number; y: number; width: number; height: number }, color: Rgba, ground: Rgba = WHITE) =>
  (x: number, y: number): Rgba => (inside(x, y, box) ? color : ground);

describe('comparePngs', () => {
  it('reports no change between identical images', () => {
    const one = image(40, 30, block({ x: 10, y: 10, width: 8, height: 8 }, BLACK));
    const outcome = comparePngs(one, one);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.metrics.changedPixels).toBe(0);
    expect(outcome.metrics.percentChanged).toBe(0);
    expect(outcome.metrics.regions).toEqual([]);
  });

  it('counts a single colour change as one region around the block', () => {
    const before = image(40, 30, block({ x: 10, y: 10, width: 8, height: 8 }, WHITE));
    const after = image(40, 30, block({ x: 10, y: 10, width: 8, height: 8 }, BLACK));
    const outcome = comparePngs(before, after);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.metrics.changedPixels).toBeGreaterThanOrEqual(60);
    expect(outcome.metrics.changedPixels).toBeLessThanOrEqual(64);
    expect(outcome.metrics.regions).toHaveLength(1);
    const [region] = outcome.metrics.regions;
    expect(region?.x).toBeLessThanOrEqual(10);
    expect(region?.y).toBeLessThanOrEqual(10);
    expect((region?.x ?? 0) + (region?.width ?? 0)).toBeGreaterThanOrEqual(18);
    expect((region?.y ?? 0) + (region?.height ?? 0)).toBeGreaterThanOrEqual(18);
  });

  it('keeps two separated changed blocks as two regions', () => {
    const before = image(80, 40, () => WHITE);
    const after = image(80, 40, (x, y) => (inside(x, y, { x: 5, y: 5, width: 6, height: 6 }) || inside(x, y, { x: 60, y: 25, width: 6, height: 6 }) ? BLACK : WHITE));
    const outcome = comparePngs(before, after);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.metrics.regions).toHaveLength(2);
  });

  it('joins nearby changes into one region and keeps distant ones apart at the gap', () => {
    const apart = REGION_GAP * 2 + 6;
    const separated = image(160, 20, (x) => (x >= 10 && x < 15) || (x >= 10 + apart && x < 15 + apart) ? BLACK : WHITE);
    const kept = comparePngs(image(160, 20, () => WHITE), separated);
    expect(kept.ok).toBe(true);
    if (kept.ok) expect(kept.metrics.regions).toHaveLength(2);
    const near = image(160, 20, (x) => (x >= 10 && x < 15) || (x >= 16 && x < 21) ? BLACK : WHITE);
    const merged = comparePngs(image(160, 20, () => WHITE), near);
    expect(merged.ok).toBe(true);
    if (merged.ok) expect(merged.metrics.regions).toHaveLength(1);
  });

  it('detects a moved element across both its old and new place', () => {
    const before = image(60, 30, block({ x: 5, y: 5, width: 10, height: 10 }, BLACK));
    const after = image(60, 30, block({ x: 25, y: 5, width: 10, height: 10 }, BLACK));
    const outcome = comparePngs(before, after);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // The vacated and the occupied place are farther apart than the grouping gap: two regions.
    expect(outcome.metrics.regions).toHaveLength(2);
    const left = Math.min(...outcome.metrics.regions.map((region) => region.x));
    const right = Math.max(...outcome.metrics.regions.map((region) => region.x + region.width));
    expect(left).toBeLessThanOrEqual(5);
    expect(right).toBeGreaterThanOrEqual(35);
  });

  it('detects added and removed elements', () => {
    const empty = image(40, 20, () => WHITE);
    const added = image(40, 20, block({ x: 10, y: 5, width: 5, height: 5 }, BLACK));
    const forward = comparePngs(empty, added);
    const backward = comparePngs(added, empty);
    expect(forward.ok && forward.metrics.changedPixels).toBeGreaterThan(0);
    expect(backward.ok && backward.metrics.changedPixels).toBeGreaterThan(0);
  });

  it('refuses different dimensions instead of resizing', () => {
    const outcome = comparePngs(image(40, 30, () => WHITE), image(41, 30, () => WHITE));
    expect(outcome).toEqual({ ok: false, reason: 'size-mismatch' });
  });

  it('refuses corrupt image data', () => {
    const good = image(10, 10, () => WHITE);
    const corrupt = new Uint8Array(good);
    corrupt[corrupt.length - 1] = 0;
    expect(comparePngs(good, corrupt)).toEqual({ ok: false, reason: 'unreadable-image' });
    expect(comparePngs(good, new Uint8Array([1, 2, 3]))).toEqual({ ok: false, reason: 'unreadable-image' });
  });

  it('treats a sub-threshold colour nudge as no change and a clear one as change', () => {
    const subtle = image(20, 20, () => [250, 250, 250, 255]);
    const loud = image(20, 20, () => [200, 200, 200, 255]);
    const base = image(20, 20, () => [255, 255, 255, 255]);
    const quiet = comparePngs(base, subtle);
    const clear = comparePngs(base, loud);
    expect(quiet.ok && quiet.metrics.changedPixels).toBe(0);
    expect(clear.ok && clear.metrics.changedPixels).toBeGreaterThan(0);
  });

  it('does not count antialiased edges as changed pixels but reports them apart', () => {
    const sharp = image(30, 30, (x, y) => (x + y > 30 ? BLACK : WHITE));
    const softened = image(30, 30, (x, y) => {
      const edge = x + y - 30;
      if (Math.abs(edge) > 1) return edge > 0 ? BLACK : WHITE;
      const shade = Math.round(((edge + 1) / 2) * 255);
      return [shade, shade, shade, 255];
    });
    const outcome = comparePngs(sharp, softened);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.metrics.antialiasedPixels).toBeGreaterThan(0);
  });

  it('produces a decodable difference image of the same size', () => {
    const before = image(24, 16, () => WHITE);
    const after = image(24, 16, block({ x: 4, y: 4, width: 4, height: 4 }, BLACK));
    const outcome = comparePngs(before, after);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const decoded = PNG.sync.read(Buffer.from(outcome.diffPng));
    expect(decoded.width).toBe(24);
    expect(decoded.height).toBe(16);
  });

  it('is deterministic', () => {
    const before = image(30, 20, block({ x: 2, y: 2, width: 5, height: 5 }, [10, 20, 30, 255]));
    const after = image(30, 20, block({ x: 8, y: 6, width: 7, height: 3 }, [200, 100, 50, 255]));
    const first = comparePngs(before, after);
    const second = comparePngs(before, after);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.metrics).toEqual(first.metrics);
    expect(Buffer.from(second.diffPng).equals(Buffer.from(first.diffPng))).toBe(true);
  });
});

describe('groupRegions', () => {
  it('caps the number of kept regions and says so', () => {
    const width = (MAX_REGIONS + 5) * (REGION_GAP * 2 + 3);
    const height = 10;
    const mask = new Uint8Array(width * height);
    for (let index = 0; index < MAX_REGIONS + 5; index += 1) {
      mask[5 * width + index * (REGION_GAP * 2 + 3)] = 1;
    }
    const { regions, truncated } = groupRegions(mask, width, height);
    expect(truncated).toBe(true);
    expect(regions).toHaveLength(MAX_REGIONS);
  });

  it('counts each region by the real changed pixels, not the dilated ones', () => {
    const width = 20;
    const height = 10;
    const mask = new Uint8Array(width * height);
    mask[4 * width + 5] = 1;
    mask[4 * width + 6] = 1;
    const { regions } = groupRegions(mask, width, height);
    expect(regions).toHaveLength(1);
    expect(regions[0]?.changedPixels).toBe(2);
    expect(regions[0]).toMatchObject({ x: 5, y: 4, width: 2, height: 1 });
  });
});

describe('significant regions', () => {
  it('keeps the largest regions from the whole image, not the first ones it meets', () => {
    const count = MAX_REGIONS + 10;
    const width = 80;
    const height = count * 12;
    const mask = new Uint8Array(width * height);
    for (let index = 0; index < count; index += 1) mask[(index * 12 + 2) * width + 2] = 1;
    // The largest change sits near the end of the image, past the kept count.
    for (let y = 0; y < 5; y += 1) {
      for (let x = 0; x < 5; x += 1) mask[((count - 1) * 12 + 6 + y) * width + 40 + x] = 1;
    }
    const { regions, truncated } = groupRegions(mask, width, height);
    expect(truncated).toBe(true);
    expect(regions).toHaveLength(MAX_REGIONS);
    expect(regions[0]?.changedPixels).toBe(25);
  });

  it('orders equal regions the same way on every run', () => {
    const width = 60;
    const height = 40;
    const mask = new Uint8Array(width * height);
    for (const [x, y] of [[30, 20], [10, 5], [50, 35], [10, 30]] as const) mask[y * width + x] = 1;
    const first = groupRegions(mask, width, height);
    const second = groupRegions(mask, width, height);
    expect(second).toEqual(first);
    expect(first.regions.map((region) => [region.y, region.x])).toEqual([[5, 10], [20, 30], [30, 10], [35, 50]]);
  });
});

describe('cancellation checkpoints', () => {
  it('stops between stages instead of finishing unseen work', () => {
    const before = image(30, 20, () => WHITE);
    const after = image(30, 20, () => BLACK);
    let calls = 0;
    expect(comparePngs(before, after, () => { calls += 1; return calls > 2; })).toEqual({ ok: false, reason: 'cancelled' });
    expect(calls).toBe(3);
  });

  it('does no work for an already-cancelled comparison', () => {
    expect(comparePngs(image(10, 10, () => WHITE), image(10, 10, () => BLACK), () => true)).toEqual({ ok: false, reason: 'cancelled' });
  });
});
