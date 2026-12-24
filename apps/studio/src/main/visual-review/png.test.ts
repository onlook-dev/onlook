import { describe, expect, it } from 'bun:test';
import { inspectPng, VISUAL_REVIEW_MAX_BYTES, VISUAL_REVIEW_MAX_EDGE, VISUAL_REVIEW_MAX_PIXELS } from './png.js';

function header(width: number, height: number, options: { length?: number; signature?: boolean; chunk?: string } = {}): Uint8Array {
  const whole = new Uint8Array(64);
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (options.signature !== false) whole.set(signature, 0);
  const view = new DataView(whole.buffer);
  view.setUint32(8, 13);
  const chunk = options.chunk ?? 'IHDR';
  for (let index = 0; index < 4; index += 1) whole[12 + index] = chunk.charCodeAt(index);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return options.length === undefined ? whole : whole.slice(0, options.length);
}

describe('inspectPng', () => {
  it('reads a whole PNG header', () => {
    expect(inspectPng(header(640, 480))).toEqual({ width: 640, height: 480 });
  });

  it('refuses a file that is not a PNG', () => {
    expect(inspectPng(header(640, 480, { signature: false }))).toBeNull();
  });

  it('refuses a first chunk that is not IHDR', () => {
    expect(inspectPng(header(640, 480, { chunk: 'IDAT' }))).toBeNull();
  });

  it('refuses a truncated header', () => {
    expect(inspectPng(header(640, 480, { length: 20 }))).toBeNull();
  });

  it('refuses a zero dimension', () => {
    expect(inspectPng(header(0, 480))).toBeNull();
    expect(inspectPng(header(640, 0))).toBeNull();
  });

  it('refuses a picture past the edge bound', () => {
    expect(inspectPng(header(VISUAL_REVIEW_MAX_EDGE + 1, 10))).toBeNull();
  });

  it('refuses a picture past the pixel bound even under the edge bound', () => {
    const wide = VISUAL_REVIEW_MAX_EDGE;
    const tall = Math.floor(VISUAL_REVIEW_MAX_PIXELS / wide) + 1;
    expect(tall).toBeLessThanOrEqual(VISUAL_REVIEW_MAX_EDGE);
    expect(inspectPng(header(wide, tall))).toBeNull();
  });

  it('refuses a file past the byte bound', () => {
    const oversized = new Uint8Array(VISUAL_REVIEW_MAX_BYTES + 1);
    oversized.set(header(640, 480));
    expect(inspectPng(oversized)).toBeNull();
  });
});
