import { describe, expect, it } from 'bun:test';
import type { CanvasDoc, CanvasNode } from '@studio/events';
import { sharedFrames, startLiveLink } from './live.js';
import { fetchSharedCanvas } from './shared.js';
import type { Tunnel } from './tunnel.js';

const STRINGS = { title: 'Shared Canvas', open: 'Open', openInOnlook: 'Open in Onlook', hint: 'Drag to move', fit: 'Fit', zoomIn: 'Zoom In', zoomOut: 'Zoom Out' };

function frame(id: string, homeUrl: string, over: Partial<CanvasNode> = {}): CanvasNode {
  return { id, kind: 'browser', pageId: 'pg_1', name: id, x: 0, y: 0, width: 400, height: 300, order: 0, content: { homeUrl }, ...over } as CanvasNode;
}

function canvas(...nodes: CanvasNode[]): CanvasDoc {
  return {
    schemaVersion: 1,
    docId: 'doc',
    revision: 1,
    pages: { pg_1: { id: 'pg_1', name: 'First', order: 0 } },
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
  } as CanvasDoc;
}

/** A tunnel that hands back a public name per origin and remembers what was opened and closed. */
function tunnels(failing?: string) {
  const opened: string[] = [];
  const closed: string[] = [];
  const local = new Map<string, string>();
  const open = (origin: string): Promise<Tunnel> => {
    if (origin === failing) return Promise.reject(new Error('refused'));
    const url = `https://tunnel-${String(opened.length)}.trycloudflare.com`;
    opened.push(origin);
    local.set(url, origin);
    return Promise.resolve({ url, close: () => { closed.push(origin); } });
  };
  return { opened, closed, local, open };
}

describe('what a Canvas link publishes', () => {
  it('needs one tunnel per local origin and none for a public address', () => {
    const doc = canvas(
      frame('a', 'http://localhost:5173/one'),
      frame('b', 'http://localhost:5173/two'),
      frame('c', 'http://127.0.0.1:3000/'),
      frame('d', 'https://example.com/'),
      frame('e', 'about:blank'),
    );
    expect(sharedFrames(doc)).toEqual({ frames: 4, origins: ['http://localhost:5173', 'http://127.0.0.1:3000'] });
  });

  it('serves a board that reaches every Frame through its tunnel, until stopped', async () => {
    const edge = tunnels();
    const doc = canvas(frame('a', 'http://localhost:5173/cart?step=2'), frame('b', 'https://example.com/docs'));
    const link = await startLiveLink(doc, STRINGS, edge.open);
    const boardAddress = edge.local.get(link.url)!;

    const response = await fetch(boardAddress);
    const html = await response.text();
    expect(html).toContain('data-src="https://tunnel-0.trycloudflare.com/cart?step=2"');
    expect(html).toContain('data-src="https://example.com/docs"');
    expect(html).not.toContain('localhost');
    // What another Onlook reads is the same Canvas, and passes its checks.
    const shared = await fetchSharedCanvas(boardAddress, fetch);
    expect(shared?.pages[0]?.items.map((item) => (item.kind === 'frame' ? item.url : ''))).toEqual(['https://tunnel-0.trycloudflare.com/cart?step=2', 'https://example.com/docs']);
    expect((await fetch(`${boardAddress}/anything-else`)).status).toBe(404);

    link.stop();
    expect(edge.closed.sort()).toEqual(edge.opened.sort());
    expect(fetch(boardAddress)).rejects.toThrow();
  });

  it('closes what already opened when one tunnel fails', async () => {
    const edge = tunnels('http://localhost:2');
    const doc = canvas(frame('a', 'http://localhost:1/'), frame('b', 'http://localhost:2/'), frame('c', 'http://localhost:3/'));
    await expect(startLiveLink(doc, STRINGS, edge.open)).rejects.toThrow('refused');
    expect(edge.closed.sort()).toEqual(['http://localhost:1', 'http://localhost:3']);
  });
});
