import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { isBrowserNode, type BrowserNode, type CanvasDoc } from '@studio/events';
import { canvasBoard, type BoardStrings } from './board.js';
import { sharedCanvas } from './shared.js';
import type { Tunnel } from './tunnel.js';

export interface LiveLink {
  url: string;
  stop(): void;
}

function webAddress(node: BrowserNode): URL | undefined {
  const url = URL.parse(node.content.homeUrl);
  return url?.protocol === 'http:' || url?.protocol === 'https:' ? url : undefined;
}

function isLoopback({ hostname }: URL): boolean {
  return hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '0.0.0.0' || hostname === '[::1]' || /^127(\.\d{1,3}){3}$/.test(hostname);
}

/** The Frames a viewer can be shown, and the origins on this computer they need a tunnel to. */
export function sharedFrames(doc: CanvasDoc): { frames: number; origins: string[] } {
  const addresses = Object.values(doc.nodes).filter(isBrowserNode).map(webAddress).filter((url) => url !== undefined);
  return { frames: addresses.length, origins: [...new Set(addresses.filter(isLoopback).map((url) => url.origin))] };
}

async function serve(documents: ReadonlyMap<string, { type: string; body: string }>): Promise<Server> {
  const server = createServer((request, response) => {
    const found = documents.get(request.url ?? '');
    if (found === undefined) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': `${found.type}; charset=utf-8`, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    response.end(found.body);
  });
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
  await promise;
  return server;
}

/** Tunnels every local origin the Canvas shows, then the board that lays them out. Nothing stays open when any step fails. */
export async function startLiveLink(doc: CanvasDoc, strings: BoardStrings, open: (origin: string) => Promise<Tunnel>): Promise<LiveLink> {
  const tunnels: Tunnel[] = [];
  let server: Server | undefined;
  const stop = (): void => {
    for (const tunnel of tunnels) tunnel.close();
    server?.closeAllConnections();
    server?.close();
  };
  try {
    const { origins } = sharedFrames(doc);
    // Settled, not raced: a tunnel that opens after another failed still has to be closed.
    const opened = await Promise.allSettled(origins.map(async (origin) => {
      const tunnel = await open(origin);
      tunnels.push(tunnel);
      return [origin, tunnel.url] as const;
    }));
    const published = new Map(opened.map((result) => {
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    }));
    const shared = sharedCanvas(doc, (node) => {
      const url = webAddress(node);
      if (url === undefined) return undefined;
      const tunnel = published.get(url.origin);
      return tunnel === undefined ? url.href : new URL(`${url.pathname}${url.search}${url.hash}`, tunnel).href;
    });
    server = await serve(new Map([
      ['/', { type: 'text/html', body: canvasBoard(shared, strings) }],
      ['/canvas.json', { type: 'application/json', body: JSON.stringify(shared) }],
    ]));
    const board = await open(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`);
    tunnels.push(board);
    return { url: board.url, stop };
  } catch (error) {
    stop();
    throw error;
  }
}
