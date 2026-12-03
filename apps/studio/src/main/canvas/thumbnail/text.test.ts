import { describe, expect, it } from 'bun:test';
import { thumbnailTextAtlas, type ThumbnailTextPlacement } from './text.js';

const label = (id: string, text = 'Checkout\nSecond pass'): ThumbnailTextPlacement => ({
  id, kind: 'text', text, size: 'large', scale: 0.5, order: 0,
  rect: { x: 10, y: 20, width: 200, height: 70 }, wrapWidth: 400,
});

describe('project preview text', () => {
  it('keeps words, explicit line breaks, wrapping and Canvas type sizes in isolated atlas slots', () => {
    const atlas = thumbnailTextAtlas([label('first'), label('second', 'Review')], 'font');
    expect(atlas.html).toContain('Checkout\nSecond pass');
    expect(atlas.html).toContain('width:400px;transform:scale(0.5)');
    expect(atlas.html).toContain('font-size:48px');
    expect(atlas.html).toContain('line-height:1.35');
    expect(atlas.html).toContain('white-space:pre-wrap;overflow-wrap:anywhere');
    expect(atlas.slots.get('first')).toEqual({ x: 0, y: 0, width: 200, height: 70 });
    expect(atlas.slots.get('second')).toEqual({ x: 0, y: 71, width: 200, height: 70 });
  });

  it('treats authored HTML as text and forbids remote content', () => {
    const atlas = thumbnailTextAtlas([label('label', '<img src="https://example.test" onerror="alert(1)">&')], 'font');
    expect(atlas.html).not.toContain('<img');
    expect(atlas.html).toContain('&lt;img');
    expect(atlas.html).toContain('&quot;');
    expect(atlas.html).toContain('default-src \'none\'');
  });

  it('uses the Canvas default wrapping width for unresized small and medium labels', () => {
    for (const [size, fontSize] of [['small', 16], ['medium', 28]] as const) {
      const atlas = thumbnailTextAtlas([{ ...label(size), size, wrapWidth: undefined }], 'font');
      expect(atlas.html).toContain('width:max-content;max-width:480px');
      expect(atlas.html).toContain(`font-size:${String(fontSize)}px`);
    }
  });

  it('bounds atlas slots and falls back for oversized text', () => {
    const atlas = thumbnailTextAtlas(Array.from({ length: 30 }, (_, index) => label(String(index))), 'font');
    expect(atlas.slots.size).toBe(24);
    expect(thumbnailTextAtlas([label('huge', 'a'.repeat(65_537))], 'font').slots.size).toBe(0);
  });

});
