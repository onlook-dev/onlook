import { expect, it } from 'bun:test';
import type { NativeImage } from 'electron';
import { cardShot, hasInk, PAGE_SHOT_SIZE } from './page-shot.js';

function bitmap(fill: (page: Buffer) => void): NativeImage {
  const page = Buffer.alloc(4096);
  fill(page);
  return { toBitmap: () => page } as unknown as NativeImage;
}

it('rejects a capture of one flat colour and keeps one with ink in it', () => {
  expect(hasInk(bitmap(page => { page.fill(0x7f); }))).toBe(false);
  expect(hasInk(bitmap(page => { page.fill(0x7f); page.writeUInt32LE(0xff00ff00, 2048); }))).toBe(true);
});

it('crops to the hover card well and resizes to its box at twice its scale', () => {
  let cropped: unknown;
  let resized: unknown;
  const image = {
    getSize: () => ({ width: 1600, height: 1000 }),
    crop: (rect: unknown) => {
      cropped = rect;
      return { resize: (box: unknown) => { resized = box; return { toDataURL: () => 'data:image/png;base64,shot' }; } };
    },
  } as unknown as NativeImage;
  expect(cardShot(image)).toBe('data:image/png;base64,shot');
  expect(PAGE_SHOT_SIZE).toEqual({ width: 546, height: 280 });
  expect(PAGE_SHOT_SIZE.width / PAGE_SHOT_SIZE.height).toBe(273 / 140);
  expect(cropped).toEqual({ x: 0, y: 0, width: 1600, height: 821 });
  expect(resized).toEqual({ width: 546, height: 280, quality: 'best' });
});
