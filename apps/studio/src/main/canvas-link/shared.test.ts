import { describe, expect, it } from 'bun:test';
import type { BrowserNode, CanvasDoc, CanvasNode } from '@studio/events';
import { applyOp, emptyCanvasDoc } from '../canvas/document.js';
import { fetchSharedCanvas, parseShareLink, parseSharedCanvas, sharedCanvas, sharedCanvasOps, type SharedCanvas } from './shared.js';

function canvas(pages: string[], ...nodes: CanvasNode[]): CanvasDoc {
  return {
    ...emptyCanvasDoc('doc'),
    pages: Object.fromEntries(pages.map((id, order) => [id, { id, name: id, order }])),
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
  };
}

const frame = (id: string, over: object = {}): CanvasNode =>
  ({ id, kind: 'browser', pageId: 'Home', name: id, x: -200, y: 50, width: 400, height: 300, order: 0, content: { homeUrl: 'http://localhost:1/cart' }, ...over }) as CanvasNode;

const reached = (node: BrowserNode): string => `https://shared.example/${node.id}`;

const SHARED: SharedCanvas = {
  version: 1,
  pages: [
    { name: 'Home', items: [{ kind: 'frame', x: 0, y: 0, width: 400, height: 300, name: 'Cart', url: 'https://a-b.trycloudflare.com/cart' }] },
    { name: 'Notes', items: [{ kind: 'note', x: 5, y: 6, width: 200, height: 40, text: 'Look here', size: 'large' }] },
  ],
};

const withItem = (item: object): unknown => ({ version: 1, pages: [{ name: 'Home', items: [{ ...SHARED.pages[0]!.items[0], ...item }] }] });

describe('what a Canvas publishes', () => {
  it('keeps page order, drops a page with nothing to show and a Frame nobody can reach', () => {
    const doc = canvas(['Home', 'Empty', 'Checkout'], frame('b', { pageId: 'Checkout' }), frame('a', { name: '' }), frame('gone'));
    const shared = sharedCanvas(doc, (node) => (node.id === 'gone' ? undefined : reached(node)));
    expect(shared.pages.map((page) => page.name)).toEqual(['Home', 'Checkout']);
    expect(shared.pages[0]!.items).toEqual([{ kind: 'frame', x: -200, y: 50, width: 400, height: 300, name: '/a', url: 'https://shared.example/a' }]);
  });
});

describe('opening someone else’s link', () => {
  it('takes only the links this app makes', () => {
    expect(parseShareLink(' quiet-hill-lamp.trycloudflare.com ')).toBe('https://quiet-hill-lamp.trycloudflare.com');
    expect(parseShareLink('https://quiet-hill-lamp.trycloudflare.com/?x=1')).toBe('https://quiet-hill-lamp.trycloudflare.com');
    for (const bad of [
      '', 'not a link', 'http://a.trycloudflare.com', 'https://example.com', 'https://a.trycloudflare.com.evil.example',
      'https://evil.example/a.trycloudflare.com', 'https://user@a.trycloudflare.com', 'https://a.trycloudflare.com:8443', 'https://api.trycloudflare.com', 'file:///etc/passwd',
    ]) expect(parseShareLink(bad)).toBeUndefined();
  });

  it('refuses a Canvas with anything malformed in it, or a Frame aimed at this computer', () => {
    expect(parseSharedCanvas(SHARED)).toEqual(SHARED);
    for (const bad of [
      null, {}, { version: 2, pages: SHARED.pages }, { version: 1, pages: [] },
      withItem({ url: 'http://a.example/' }), withItem({ url: 'https://localhost:3000/' }), withItem({ url: 'https://app.localhost./' }),
      withItem({ url: 'https://127.0.0.1/' }), withItem({ url: 'https://2130706433/' }), withItem({ url: 'https://192.168.1.1/' }), withItem({ url: 'https://[::1]/' }),
      withItem({ width: -1 }), withItem({ x: Number.NaN }), withItem({ kind: 'image' }),
      { version: 1, pages: [{ name: 'Home', items: Array.from({ length: 201 }, () => SHARED.pages[0]!.items[0]) }] },
    ]) expect(parseSharedCanvas(bad)).toBeUndefined();
  });

  it('gives up on an error, a redirect, junk or an oversized answer', async () => {
    const answering = (response: Response) => (() => Promise.resolve(response)) as unknown as typeof fetch;
    expect(await fetchSharedCanvas('https://a.trycloudflare.com', answering(Response.json(SHARED)))).toEqual(SHARED);
    expect(await fetchSharedCanvas('https://a.trycloudflare.com', answering(new Response('no', { status: 502 })))).toBeUndefined();
    expect(await fetchSharedCanvas('https://a.trycloudflare.com', answering(new Response('<html>')))).toBeUndefined();
    expect(await fetchSharedCanvas('https://a.trycloudflare.com', answering(new Response(`${JSON.stringify(SHARED)}${' '.repeat(600_000)}`)))).toBeUndefined();
    expect(await fetchSharedCanvas('https://a.trycloudflare.com', (() => Promise.reject(new TypeError('redirect'))) as unknown as typeof fetch)).toBeUndefined();
  });

  it('adds new pages the real Canvas accepts, after the ones already there', () => {
    let minted = 0;
    let doc = canvas(['Home'], frame('mine'));
    for (const op of sharedCanvasOps(doc, SHARED, (name) => `Shared · ${name}`, () => `id-${String((minted += 1))}`)) {
      const result = applyOp(doc, op, { author: 'user', at: '2026-01-01T00:00:00.000Z', batchId: undefined, restoring: false });
      if (!result.ok) throw new Error(result.reason);
      doc = result.doc;
    }
    expect(Object.values(doc.pages).sort((a, b) => a.order - b.order).map((page) => page.name)).toEqual(['Home', 'Shared · Home', 'Shared · Notes']);
    expect(Object.values(doc.nodes).map((node) => node.kind).sort()).toEqual(['browser', 'browser', 'text']);
    expect(doc.nodes['mine']).toBeDefined();
  });
});
