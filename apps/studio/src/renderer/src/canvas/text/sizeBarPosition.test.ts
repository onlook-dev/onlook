import { describe, expect, it } from 'bun:test';
import { REGION } from '../../layout.js';
import { textSizeBarPosition } from './sizeBarPosition.js';

const BOX = { x: 0, y: 0, width: 40, height: 34 };
const PANE = { width: 1280, height: 800 };
const COVER = { start: 319, end: 307 };

describe('keeping text sizes inside the visible canvas', () => {
  it('constrains the full surface, not only its centre, beside both panels', () => {
    const style = textSizeBarPosition(BOX, { x: 350, y: 200, zoom: 1 }, PANE, COVER);
    expect(style.transform).toBe('scale(1) translate(clamp(-43px, -50%, calc(595px - 100%)), clamp(-86px, -100%, calc(542px - 100%)))');
    expect(style.maxWidth).toBe(638);
    expect(style.maxHeight).toBe(628);
  });

  it('keeps screen-sized bounds while the canvas zooms and pans', () => {
    for (const zoom of [0.1, 0.5, 1, 2, 4]) {
      const style = textSizeBarPosition(BOX, { x: 900, y: -120, zoom }, PANE, COVER);
      expect(style.left).toBe(20);
      expect(Number(style.top) * zoom).toBeCloseTo(-14);
      expect(style.maxWidth).toBe(638);
      expect(style.maxHeight).toBe(628);
      expect(style.transform).toStartWith(`scale(${String(1 / zoom)}) translate(clamp(`);
    }
  });

  it('uses current panel widths and gives hidden panels their space back', () => {
    const camera = { x: 0, y: 0, zoom: 1 };
    expect(textSizeBarPosition(BOX, camera, PANE, { start: 500, end: 400 }).maxWidth).toBe(364);
    expect(textSizeBarPosition(BOX, camera, PANE, { start: 0, end: 0 }).maxWidth).toBe(1264);
  });

  it('reserves the toolbar and never emits a negative size when the pane is covered', () => {
    const camera = { x: 0, y: 0, zoom: 1 };
    const style = textSizeBarPosition(BOX, camera, { width: 400, height: 100 }, COVER);
    expect(style.maxWidth).toBe(0);
    expect(style.maxHeight).toBe(0);
    expect(REGION.canvasToolbar).toBeGreaterThanOrEqual(64);
  });
});
