import {
  CANVAS_TEXT_SIZES,
  isBrowserNode,
  resolveNodePageId,
  type BrowserNode,
  type CanvasDoc,
  type CanvasOp,
  type CanvasTextSize,
} from '@studio/events';

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type SharedItem = Box & ({ kind: 'frame'; name: string; url: string } | { kind: 'note'; text: string; size: CanvasTextSize });

/** What a link publishes: the whole of it, for the browser view and for another Onlook. */
export interface SharedCanvas {
  version: 1;
  pages: { name: string; items: SharedItem[] }[];
}

/** The Canvas as a viewer may have it; `addressOf` answers where they reach a Frame, and one with no answer is left out. */
export function sharedCanvas(doc: CanvasDoc, addressOf: (node: BrowserNode) => string | undefined): SharedCanvas {
  const byPage = new Map<string, SharedItem[]>();
  for (const node of Object.values(doc.nodes).sort((a, b) => a.order - b.order)) {
    const { x, y, width, height } = node;
    let item: SharedItem;
    if (isBrowserNode(node)) {
      const url = addressOf(node);
      if (url === undefined) continue;
      item = { kind: 'frame', x, y, width, height, name: node.name.trim() || new URL(url).pathname, url };
    } else if (node.kind === 'text') {
      item = { kind: 'note', x, y, width, height, text: node.content.text, size: node.content.size };
    } else continue;
    const pageId = resolveNodePageId(doc, node);
    const onPage = byPage.get(pageId);
    if (onPage === undefined) byPage.set(pageId, [item]);
    else onPage.push(item);
  }
  const pages = Object.values(doc.pages)
    .sort((a, b) => a.order - b.order)
    .flatMap(({ id, name }) => {
      const items = byPage.get(id);
      return items === undefined ? [] : [{ name, items }];
    });
  return { version: 1, pages };
}

const SHARE_HOST = /^(?!api\.)[a-z0-9-]+\.trycloudflare\.com$/;

/** The origin of a link this app made, from what a person pasted or a browser handed over; anything else is refused. */
export function parseShareLink(raw: string): string | undefined {
  const text = raw.trim();
  const url = URL.parse(text.includes('://') ? text : `https://${text}`);
  return url?.protocol === 'https:' && url.port === '' && url.username === '' && url.password === '' && SHARE_HOST.test(url.hostname)
    ? url.origin
    : undefined;
}

const MAX_PAGES = 20;
const MAX_ITEMS = 200;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const isText = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max;
const isWithin = (value: unknown, min: number, max: number): value is number => typeof value === 'number' && value >= min && value <= max;

function item(value: unknown): SharedItem | undefined {
  if (!isRecord(value)) return undefined;
  const { x, y, width, height, kind } = value;
  if (!isWithin(x, -1e6, 1e6) || !isWithin(y, -1e6, 1e6) || !isWithin(width, 1, 8000) || !isWithin(height, 1, 8000)) return undefined;
  const box = { x, y, width, height };
  if (kind === 'frame') {
    const { name, url } = value;
    // Secure addresses only: a stranger's Canvas must not point a Frame at this computer.
    return isText(name, 200) && isText(url, 2048) && URL.parse(url)?.protocol === 'https:' && !isLocal(url) ? { kind, ...box, name, url } : undefined;
  }
  if (kind === 'note') {
    const { text, size } = value;
    return isText(text, 5000) && CANVAS_TEXT_SIZES.includes(size as CanvasTextSize) ? { kind, ...box, text, size: size as CanvasTextSize } : undefined;
  }
  return undefined;
}

function isLocal(address: string): boolean {
  const hostname = new URL(address).hostname.replace(/\.$/, '');
  return hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.startsWith('[') || /^(0|10|127|169\.254|172\.(1[6-9]|2\d|3[01])|192\.168)\./.test(hostname);
}

/** A stranger's `canvas.json`, checked field by field: all of it is well formed or none of it is taken. */
export function parseSharedCanvas(value: unknown): SharedCanvas | undefined {
  if (!isRecord(value) || value['version'] !== 1 || !Array.isArray(value['pages']) || value['pages'].length > MAX_PAGES) return undefined;
  let count = 0;
  const pages: SharedCanvas['pages'] = [];
  for (const page of value['pages']) {
    if (!isRecord(page) || !isText(page['name'], 200) || !Array.isArray(page['items'])) return undefined;
    count += page['items'].length;
    if (count > MAX_ITEMS) return undefined;
    const items = page['items'].map(item);
    if (!items.every((entry) => entry !== undefined)) return undefined;
    pages.push({ name: page['name'], items });
  }
  return pages.length === 0 ? undefined : { version: 1, pages };
}

const MAX_BYTES = 512 * 1024;

/** `undefined` for a link that doesn't answer with a Canvas. */
export async function fetchSharedCanvas(origin: string, request: typeof fetch): Promise<SharedCanvas | undefined> {
  try {
    const response = await request(`${origin}/canvas.json`, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
    if (!response.ok || response.body === null) return undefined;
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > MAX_BYTES) return undefined;
      chunks.push(chunk);
    }
    return parseSharedCanvas(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } catch {
    return undefined;
  }
}

/** New pages after the ones the Canvas has, so nothing already there moves. */
export function sharedCanvasOps(
  doc: CanvasDoc,
  shared: SharedCanvas,
  nameOf: (page: string) => string,
  mintId: () => string,
): CanvasOp[] {
  const last = Math.max(-1, ...Object.values(doc.pages).map((page) => page.order));
  return shared.pages.flatMap((page, index): CanvasOp[] => {
    const pageId = mintId();
    return [
      { type: 'create-page', page: { id: pageId, name: nameOf(page.name), order: last + 1 + index } },
      ...page.items.map((entry, order): CanvasOp => {
        const { x, y, width, height } = entry;
        const base = { id: mintId(), pageId, x, y, width, height, order };
        return {
          type: 'create',
          node: entry.kind === 'frame'
            ? { ...base, kind: 'browser', name: entry.name, content: { homeUrl: entry.url } }
            : { ...base, kind: 'text', name: '', content: { text: entry.text, size: entry.size } },
        };
      }),
    ];
  });
}
