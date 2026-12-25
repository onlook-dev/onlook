import { describe, expect, it } from 'bun:test';
import { canvasBoard } from './board.js';
import type { SharedCanvas } from './shared.js';

const STRINGS = { title: 'Shared Canvas', open: 'Open', openInOnlook: 'Open in Onlook', hint: 'Drag to move', fit: 'Fit', zoomIn: 'Zoom In', zoomOut: 'Zoom Out' };

const HOSTILE: SharedCanvas = {
  version: 1,
  pages: [
    {
      name: '<b>Home</b>',
      items: [
        { kind: 'frame', x: -200, y: 50, width: 400, height: 300, name: '"><img onerror=x>', url: 'https://shared.example/"onload="x' },
        { kind: 'note', x: 0, y: 0, width: 200, height: 40, size: 'medium', text: '</p><script>alert(1)</script>' },
      ],
    },
    { name: 'Checkout', items: [] },
  ],
};

describe('the shared board', () => {
  it('writes names, notes and addresses as text, never as markup', () => {
    const html = canvasBoard(HOSTILE, STRINGS);
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<b>Home');
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('"onload="x');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('ships a script a browser can parse, and leaves Frames unloaded until seen', () => {
    const html = canvasBoard(HOSTILE, STRINGS);
    const script = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
    expect(() => new Function(script)).not.toThrow();
    expect(html).not.toContain(' src="https://');
    expect(html).toContain('data-src="https://shared.example/');
  });
});
