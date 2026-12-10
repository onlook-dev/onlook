import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { MAX_CANVAS_OPS_PER_REQUEST, type BrowserNode, type CanvasDoc, type CanvasOpEntry } from '@studio/events';
import { clearWorkspaceImages, readImage, registerImage, resetImagesStore } from '../images/store.js';
import { applyOp, emptyCanvasDoc } from './document.js';
import { cloneCanvasDocument, duplicateFrameRebindOps } from './duplicate.js';
import { placeFirstFrame } from '../workspace/create-project.js';

const previousRoot = process.env['STUDIO_STATE_ROOT'];
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'duplicate-canvas-'));
  process.env['STUDIO_STATE_ROOT'] = root;
  resetImagesStore();
});

afterEach(() => {
  resetImagesStore();
  if (previousRoot === undefined) delete process.env['STUDIO_STATE_ROOT'];
  else process.env['STUDIO_STATE_ROOT'] = previousRoot;
  rmSync(root, { recursive: true, force: true });
});

describe('Make a copy Canvas ownership (ONL-2515)', () => {
  it('keeps a canceled queued placement from overwriting a newer copied preview', async () => {
    let doc = emptyCanvasDoc('canceled-copy');
    doc.pages.page = { id: 'page', name: 'Page', order: 0 };
    doc.nodes.frame = {
      id: 'frame', pageId: 'page', kind: 'browser', name: 'Products',
      x: 0, y: 0, width: 640, height: 480, order: 0,
      content: { homeUrl: 'about:blank', pendingHomeUrl: 'http://localhost:4317/products?sort=new#details' },
    };
    const controller = new AbortController();
    const queue: (() => void)[] = [];
    const commit: Parameters<typeof placeFirstFrame>[0] = async (resolve) => {
      const ops = resolve(doc);
      if ('reason' in ops) return { ok: false, reason: ops.reason };
      const entries: CanvasOpEntry[] = [];
      for (const op of ops) {
        const applied = applyOp(doc, op, { author: 'system', at: '2026-12-07T12:00:00.000Z' });
        if (!applied.ok) return applied;
        doc = applied.doc;
        entries.push(applied.entry);
      }
      return { ok: true, doc, entries };
    };
    const stale = placeFirstFrame((resolve) => new Promise((answer) => {
      queue.push(() => { void commit((current) => controller.signal.aborted ? { reason: 'canceled' } : resolve(current)).then(answer); });
    }), { kind: 'manual', port: 5182, url: 'https://stale.localhost/old' });
    expect(queue).toHaveLength(1);
    controller.abort();
    const fresh = await placeFirstFrame(commit, { kind: 'detected', port: 6193, url: 'https://current.localhost/design?theme=dark#canvas' });
    expect(fresh.kind).toBe('placed');
    const before = structuredClone(doc);
    queue.shift()!();
    expect(await stale).toEqual({ kind: 'not-placed', reason: 'canceled' });
    expect(doc).toEqual(before);
    expect(doc.nodes.frame?.content).toEqual({ homeUrl: 'https://current.localhost/products?sort=new#details' });
  });

  it.each([
    ['https://source.localhost:8443/', 'https://copy.preview.test:9443/design?theme=dark#canvas'],
    ['https://source.preview.test:8443/', 'https://copy.localhost/design?theme=dark#canvas'],
    ['https://source.preview.test/', undefined],
  ] as const)('parks only source-owned homes from %s before binding the destination %s', async (sourcePreviewUrl, destinationPreviewUrl) => {
    const source = emptyCanvasDoc('source-preview');
    source.pages.page = { id: 'page', name: 'Page', order: 0 };
    const box = { pageId: 'page', x: 0, y: 0, width: 640, height: 480, order: 0 };
    const route = '/products?sort=new#details';
    source.nodes = {
      root: { ...box, id: 'root', name: 'Root', kind: 'browser', content: { homeUrl: sourcePreviewUrl } },
      route: { ...box, id: 'route', name: 'Route', kind: 'browser', content: { homeUrl: new URL(route, sourcePreviewUrl).toString() } },
      pending: { ...box, id: 'pending', name: 'Pending', kind: 'browser', content: { homeUrl: 'about:blank', pendingHomeUrl: new URL('/pricing', sourcePreviewUrl).toString() } },
      reference: { ...box, id: 'reference', name: 'Reference', kind: 'browser', content: { homeUrl: 'https://reference.preview.test/guide' } },
      proxy: { ...box, id: 'proxy', name: 'Proxy', kind: 'browser', content: { homeUrl: 'http://unrelated.localhost:4317/settings' } },
    };
    const before = structuredClone(source);
    let { doc } = await cloneCanvasDocument(source, 'copy-preview', join(root, 'copy-preview'), { kind: 'manual', port: 4317, url: sourcePreviewUrl });
    const owned = Object.values(doc.nodes).filter((node) => ['Root', 'Route', 'Pending'].includes(node.name));
    expect(owned.map((node) => node.content)).toEqual([
      { homeUrl: 'about:blank', pendingHomeUrl: sourcePreviewUrl },
      { homeUrl: 'about:blank', pendingHomeUrl: new URL(route, sourcePreviewUrl).href },
      { homeUrl: 'about:blank', pendingHomeUrl: new URL('/pricing', sourcePreviewUrl).href },
    ]);
    const preview = destinationPreviewUrl === undefined
      ? { kind: 'port' as const, port: 5182 }
      : { kind: 'manual' as const, port: 5182, url: destinationPreviewUrl };
    const ops = duplicateFrameRebindOps(doc, preview);
    expect(ops).toHaveLength(3);
    for (const op of ops) {
      const result = applyOp(doc, op, { author: 'system', at: '2026-12-07T12:00:00.000Z' });
      if (!result.ok) throw new Error(result.reason);
      doc = result.doc;
    }
    const destination = destinationPreviewUrl ?? 'http://localhost:5182/';
    expect(Object.values(doc.nodes).map((node) => node.content)).toEqual([
      { homeUrl: destination },
      { homeUrl: preview.kind === 'port' ? destination : new URL(route, destination).href },
      { homeUrl: preview.kind === 'port' ? destination : new URL('/pricing', destination).href },
      { homeUrl: 'https://reference.preview.test/guide' },
      { homeUrl: 'http://unrelated.localhost:4317/settings' },
    ]);
    expect(duplicateFrameRebindOps(doc, preview)).toEqual([]);
    expect(source).toEqual(before);
  });

  it.each([
    ['http://preview.localhost/design?theme=dark#canvas', 'http://preview.localhost'],
    ['https://preview.localhost/design?theme=dark#canvas', 'https://preview.localhost'],
    ['http://preview.localhost:80/design?theme=dark#canvas', 'http://preview.localhost'],
    ['https://preview.localhost:443/design?theme=dark#canvas', 'https://preview.localhost'],
    ['http://preview.localhost:8080/design?theme=dark#canvas', 'http://preview.localhost:8080'],
    ['https://preview.localhost:8443/design?theme=dark#canvas', 'https://preview.localhost:8443'],
  ])('rebinds pending routes to the exact proxy origin of %s', (previewUrl, origin) => {
    const doc = emptyCanvasDoc('pending-preview');
    const box = { pageId: 'page', name: '', x: 0, y: 0, width: 640, height: 480, order: 0 };
    doc.nodes = {
      root: { ...box, id: 'root', kind: 'browser', content: { homeUrl: 'about:blank', pendingHomeUrl: 'http://localhost:4317/' } },
      route: { ...box, id: 'route', kind: 'browser', content: { homeUrl: 'about:blank', pendingHomeUrl: 'http://localhost:4317/products?sort=new#details' } },
      query: { ...box, id: 'query', kind: 'browser', content: { homeUrl: 'about:blank', pendingHomeUrl: 'http://localhost:4317/?sort=new#details' } },
    };
    const before = structuredClone(doc);

    expect(duplicateFrameRebindOps(doc, { kind: 'manual', port: 5182, url: previewUrl })).toEqual([
      { type: 'set-home-url', id: 'root', homeUrl: new URL(previewUrl).toString() },
      { type: 'set-home-url', id: 'route', homeUrl: `${origin}/products?sort=new#details` },
      { type: 'set-home-url', id: 'query', homeUrl: `${origin}/?sort=new#details` },
    ]);
    expect(doc).toEqual(before);
  });

  for (const pending of ['http://localhost:4317/?', 'http://localhost:4317/#']) {
    it(`preserves the original root details when rebinding only a port: ${pending}`, () => {
      const doc = emptyCanvasDoc('pending-port');
      doc.nodes.root = {
        id: 'root', pageId: 'page', name: '', kind: 'browser', x: 0, y: 0, width: 640, height: 480, order: 0,
        content: { homeUrl: 'about:blank', pendingHomeUrl: pending },
      };
      expect(duplicateFrameRebindOps(doc, { kind: 'port', port: 5182 })).toEqual([
        { type: 'set-home-url', id: 'root', homeUrl: pending.replace(':4317', ':5182') },
      ]);
    });
  }

  it('does not reopen a parked named address when copying an unbound copy', async () => {
    const sourceUrl = 'https://source.preview.test/products?sort=new#details';
    const source = emptyCanvasDoc('unbound-copy');
    source.pages.page = { id: 'page', name: 'Page', order: 0 };
    source.nodes.frame = {
      id: 'frame', pageId: 'page', kind: 'browser', name: 'Products', x: 0, y: 0, width: 640, height: 480, order: 0,
      content: { homeUrl: 'about:blank', pendingHomeUrl: sourceUrl },
    };
    for (const preview of [undefined, { kind: 'port', port: 4317 }] as const) {
      const { doc } = await cloneCanvasDocument(source, 'nested-copy', join(root, 'nested-copy'), preview);
      const [frame] = Object.values(doc.nodes);
      expect(frame?.content).toEqual({ homeUrl: 'about:blank', pendingHomeUrl: sourceUrl });
      expect(duplicateFrameRebindOps(doc, { kind: 'port', port: 5182 })).toEqual([
        { type: 'set-home-url', id: frame?.id, homeUrl: 'http://localhost:5182/' },
      ]);
      expect(duplicateFrameRebindOps(doc, { kind: 'detected', port: 5182, url: 'https://copy.preview.test/design' })).toEqual([
        { type: 'set-home-url', id: frame?.id, homeUrl: 'https://copy.preview.test/products?sort=new#details' },
      ]);
    }
  });

  it('drains all 1001 copied homes during first-frame placement and repeated setup is a no-op', async () => {
    let doc = emptyCanvasDoc('large-copy');
    doc.pages.page = { id: 'page', name: 'Page', order: 0 };
    for (let index = 0; index < 1001; index += 1) {
      const id = `frame-${index}`;
      doc.nodes[id] = {
        id, pageId: 'page', kind: 'browser', name: id, x: 0, y: 0, width: 640, height: 480, order: index,
        content: { homeUrl: 'about:blank', pendingHomeUrl: `http://localhost:4317/route/${index}?sort=new#details` },
      };
    }
    const external: BrowserNode = {
      id: 'external', pageId: 'page', kind: 'browser', name: 'Reference',
      x: 0, y: 0, width: 640, height: 480, order: 1001,
      content: { homeUrl: 'https://example.com/reference?q=one#section' },
    };
    doc.nodes.external = external;
    const batches: number[] = [];
    const entries: CanvasOpEntry[] = [];
    const apply: Parameters<typeof placeFirstFrame>[0] = async (resolve) => {
      const ops = resolve(doc);
      if ('reason' in ops) return { ok: false, reason: ops.reason };
      batches.push(ops.length);
      if (ops.length > MAX_CANVAS_OPS_PER_REQUEST) return { ok: false, reason: 'too many operations' };
      const committed: CanvasOpEntry[] = [];
      for (const op of ops) {
        const result = applyOp(doc, op, { author: 'system', at: '2026-10-14T12:00:00.000Z' });
        if (!result.ok) return result;
        doc = result.doc;
        committed.push(result.entry);
        entries.push(result.entry);
      }
      return { ok: true, doc, entries: committed };
    };
    const answer = await placeFirstFrame(apply, { kind: 'port', port: 5182 });
    expect(answer.kind).toBe('placed');
    expect(batches.filter((size) => size > 0)).toEqual([1000, 1]);
    expect(entries).toHaveLength(1001);
    for (let index = 0; index < 1001; index += 1) {
      const frame = doc.nodes[`frame-${index}`];
      if (frame?.kind !== 'browser') throw new Error('expected rebound browser');
      expect(frame.content).toEqual({ homeUrl: `http://localhost:5182/route/${index}?sort=new#details` });
    }
    expect(doc.nodes.external).toEqual(external);
    expect((await placeFirstFrame(apply, { kind: 'port', port: 5182 })).kind).toBe('already-shown');
    expect(entries).toHaveLength(1001);
  });

  it('keeps remote, blank, and legacy homes usable while holding only local or already-pending Frames', async () => {
    const source = emptyCanvasDoc('mixed-homes');
    source.pages.page = { id: 'page', name: 'Page', order: 0 };
    const box = { pageId: 'page', name: '', x: 0, y: 0, width: 640, height: 480, order: 0 };
    source.nodes = {
      local: { ...box, id: 'local', kind: 'browser', content: { homeUrl: 'http://localhost:4317/products' } },
      remote: { ...box, id: 'remote', kind: 'browser', content: { homeUrl: 'https://example.com/reference' } },
      blank: { ...box, id: 'blank', kind: 'browser', content: { homeUrl: 'about:blank' } },
      legacy: { ...box, id: 'legacy', kind: 'browser', content: { homeUrl: 'legacy home value' } },
      pending: { ...box, id: 'pending', kind: 'browser', content: { homeUrl: 'about:blank', pendingHomeUrl: 'http://localhost:4317/pricing' } },
    };
    const { doc } = await cloneCanvasDocument(source, 'mixed-copy', join(root, 'mixed-copy'), { kind: 'port', port: 4317 });
    const homes = Object.values(doc.nodes).map((node) => node.content);
    expect(homes).toEqual([
      { homeUrl: 'about:blank', pendingHomeUrl: 'http://localhost:4317/products' },
      { homeUrl: 'https://example.com/reference' },
      { homeUrl: 'about:blank' },
      { homeUrl: 'legacy home value' },
      { homeUrl: 'about:blank', pendingHomeUrl: 'http://localhost:4317/pricing' },
    ]);
    expect(duplicateFrameRebindOps(doc, { kind: 'port', port: 5182 })).toHaveLength(2);
  });

  it('rebinds only the source app port and preserves unrelated local Frames, including pending homes', async () => {
    const source = emptyCanvasDoc('multiple-local-ports');
    source.pages.page = { id: 'page', name: 'Page', order: 0 };
    const box = { pageId: 'page', name: '', x: 0, y: 0, width: 640, height: 480, order: 0 };
    source.nodes = {
      app: { ...box, id: 'app', kind: 'browser', content: { homeUrl: 'http://localhost:4317/products?sort=new#details' } },
      storybook: { ...box, id: 'storybook', kind: 'browser', content: { homeUrl: 'http://localhost:6006/?path=/story/button' } },
      pendingApp: { ...box, id: 'pendingApp', kind: 'browser', content: { homeUrl: 'about:blank', pendingHomeUrl: 'http://127.0.0.1:4317/pricing' } },
      pendingStorybook: { ...box, id: 'pendingStorybook', kind: 'browser', content: { homeUrl: 'about:blank', pendingHomeUrl: 'http://localhost:6006/?path=/story/input' } },
    };
    const before = structuredClone(source);
    let { doc } = await cloneCanvasDocument(source, 'multiple-local-ports-copy', join(root, 'multiple-local-ports-copy'), { kind: 'port', port: 4317 });

    expect(source).toEqual(before);
    expect(Object.values(doc.nodes).map((node) => node.content)).toEqual([
      { homeUrl: 'about:blank', pendingHomeUrl: 'http://localhost:4317/products?sort=new#details' },
      { homeUrl: 'http://localhost:6006/?path=/story/button' },
      { homeUrl: 'about:blank', pendingHomeUrl: 'http://127.0.0.1:4317/pricing' },
      { homeUrl: 'http://localhost:6006/?path=/story/input' },
    ]);
    const ops = duplicateFrameRebindOps(doc, { kind: 'port', port: 5182 });
    expect(ops).toHaveLength(2);
    for (const op of ops) {
      const result = applyOp(doc, op, { author: 'system', at: '2026-10-14T12:00:00.000Z' });
      if (!result.ok) throw new Error(result.reason);
      doc = result.doc;
    }
    expect(Object.values(doc.nodes).map((node) => node.content)).toEqual([
      { homeUrl: 'http://localhost:5182/products?sort=new#details' },
      { homeUrl: 'http://localhost:6006/?path=/story/button' },
      { homeUrl: 'http://localhost:5182/pricing' },
      { homeUrl: 'http://localhost:6006/?path=/story/input' },
    ]);
    expect(duplicateFrameRebindOps(doc, { kind: 'port', port: 5182 })).toEqual([]);
  });

  it('preserves local addresses when the source app port is unknown', async () => {
    const source = emptyCanvasDoc('unknown-source-port');
    source.pages.page = { id: 'page', name: 'Page', order: 0 };
    const box = { pageId: 'page', name: '', x: 0, y: 0, width: 640, height: 480, order: 0 };
    source.nodes = {
      app: { ...box, id: 'app', kind: 'browser', content: { homeUrl: 'http://localhost:4317/products' } },
      storybook: { ...box, id: 'storybook', kind: 'browser', content: { homeUrl: 'http://localhost:6006/?path=/story/button' } },
    };

    const { doc } = await cloneCanvasDocument(source, 'unknown-source-port-copy', join(root, 'unknown-source-port-copy'), undefined);

    expect(Object.values(doc.nodes).map((node) => node.content)).toEqual([
      { homeUrl: 'http://localhost:4317/products' },
      { homeUrl: 'http://localhost:6006/?path=/story/button' },
    ]);
    expect(duplicateFrameRebindOps(doc, { kind: 'port', port: 5182 })).toEqual([]);
  });

  it('keeps parked app provenance through a copy of a copy with no known server port', async () => {
    const source = emptyCanvasDoc('unstarted-copy');
    source.pages.page = { id: 'page', name: 'Page', order: 0 };
    const box = { pageId: 'page', name: '', x: 0, y: 0, width: 640, height: 480, order: 0 };
    source.nodes = {
      app: { ...box, id: 'app', kind: 'browser', content: { homeUrl: 'about:blank', pendingHomeUrl: 'http://localhost:4317/products?sort=new#details' } },
      storybook: { ...box, id: 'storybook', kind: 'browser', content: { homeUrl: 'http://localhost:6006/?path=/story/button' } },
    };
    const before = structuredClone(source);
    const { doc: firstCopy } = await cloneCanvasDocument(source, 'first-copy', join(root, 'first-copy'), undefined);
    const firstCopyBefore = structuredClone(firstCopy);
    let { doc } = await cloneCanvasDocument(firstCopy, 'second-copy', join(root, 'second-copy'), undefined);

    expect(source).toEqual(before);
    expect(firstCopy).toEqual(firstCopyBefore);
    expect(Object.values(doc.nodes).map((node) => node.content)).toEqual([
      { homeUrl: 'about:blank', pendingHomeUrl: 'http://localhost:4317/products?sort=new#details' },
      { homeUrl: 'http://localhost:6006/?path=/story/button' },
    ]);
    const ops = duplicateFrameRebindOps(doc, { kind: 'port', port: 5182 });
    expect(ops).toHaveLength(1);
    for (const op of ops) {
      const result = applyOp(doc, op, { author: 'system', at: '2026-10-14T12:00:00.000Z' });
      if (!result.ok) throw new Error(result.reason);
      doc = result.doc;
    }
    expect(Object.values(doc.nodes).map((node) => node.content)).toEqual([
      { homeUrl: 'http://localhost:5182/products?sort=new#details' },
      { homeUrl: 'http://localhost:6006/?path=/story/button' },
    ]);
    expect(duplicateFrameRebindOps(doc, { kind: 'port', port: 5182 })).toEqual([]);
  });

  it('binds named pending previews but leaves a legacy malformed home readable', () => {
    const doc = emptyCanvasDoc('pending-document');
    const box = { pageId: 'page', name: '', x: 0, y: 0, width: 640, height: 480, order: 0 };
    doc.nodes = {
      local: { ...box, id: 'local', kind: 'browser', content: { homeUrl: 'about:blank', pendingHomeUrl: 'http://localhost:4317/products?sort=new#details' } },
      named: { ...box, id: 'named', kind: 'browser', content: { homeUrl: 'about:blank', pendingHomeUrl: 'https://original.preview.test/products?q=one#section' } },
      proxy: { ...box, id: 'proxy', kind: 'browser', content: { homeUrl: 'about:blank', pendingHomeUrl: 'https://original.localhost/products?q=one#section' } },
      legacy: { ...box, id: 'legacy', kind: 'browser', content: { homeUrl: 'about:blank', pendingHomeUrl: 'legacy home value' } },
    };
    expect(duplicateFrameRebindOps(doc, { kind: 'manual', port: 5182, url: 'https://destination.preview.test/design' })).toEqual([
      { type: 'set-home-url', id: 'local', homeUrl: 'https://destination.preview.test/products?sort=new#details' },
      { type: 'set-home-url', id: 'named', homeUrl: 'https://destination.preview.test/products?q=one#section' },
      { type: 'set-home-url', id: 'proxy', homeUrl: 'https://destination.preview.test/products?q=one#section' },
      { type: 'set-home-url', id: 'legacy', homeUrl: 'legacy home value' },
    ]);
  });

  it('refuses an empty pending home at the existing document create boundary', () => {
    const doc = emptyCanvasDoc('pending-validation');
    doc.pages.page = { id: 'page', name: 'Page', order: 0 };
    const result = applyOp(doc, {
      type: 'create',
      node: { id: 'frame', pageId: 'page', kind: 'browser', name: '', x: 0, y: 0, width: 640, height: 480, order: 0, content: { homeUrl: 'about:blank', pendingHomeUrl: '' } },
    }, { author: 'user', at: '2026-10-14T12:00:00.000Z' });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected pending-home refusal');
    expect(result.reason).toContain('pendingHomeUrl');
  });

  it('copies every page and node, keeps routes and artifacts, and owns independent image bytes', async () => {
    const sourceCwd = join(root, 'source');
    const destinationCwd = join(root, 'destination');
    const bytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    const registered = registerImage(sourceCwd, bytes, { allowSvg: true });
    if (!registered.ok) throw new Error('expected fixture image registration');
    const source: CanvasDoc = emptyCanvasDoc('source-document');
    source.revision = 12;
    source.pages = {
      first: { id: 'first', name: 'Home', order: 0 },
      second: { id: 'second', name: 'Details', order: 1 },
    };
    const box = { name: '', x: 20, y: 30, width: 640, height: 480, order: 0 };
    source.nodes = {
      frame: { ...box, id: 'frame', pageId: 'first', kind: 'browser', content: { homeUrl: 'http://localhost:4317/products?sort=new#details' } },
      text: { ...box, id: 'text', pageId: 'second', kind: 'text', content: { text: 'Notes', size: 'medium' } },
      image: { ...box, id: 'image', pageId: 'second', kind: 'image', content: { imageId: registered.image.id, name: 'Sketch', originalWidth: 640, originalHeight: 480 } },
      artifact: { ...box, id: 'artifact', pageId: 'first', kind: 'artifact', content: { artifactId: 'independent-artifact', title: 'Guide', pagePath: '/guide.html' } },
    };
    const before = structuredClone(source);

    const { doc, pageIds } = await cloneCanvasDocument(source, 'destination-document', destinationCwd, { kind: 'port', port: 4317 });

    expect(source).toEqual(before);
    expect(doc.docId).toBe('destination-document');
    expect(doc.revision).toBe(0);
    expect(Object.values(doc.pages).map((page) => page.name)).toEqual(['Home', 'Details']);
    expect(pageIds.first).toBeDefined();
    expect(pageIds.second).toBeDefined();
    expect(Object.values(doc.nodes)).toHaveLength(4);
    for (const node of Object.values(doc.nodes)) {
      expect(source.nodes[node.id]).toBeUndefined();
      expect(doc.pages[node.pageId]).toBeDefined();
      expect(node.x).toBe(20);
      expect(node.width).toBe(640);
    }
    const frame = Object.values(doc.nodes).find((node) => node.kind === 'browser');
    if (frame?.kind !== 'browser') throw new Error('expected cloned browser node');
    expect(frame.content).toEqual({ homeUrl: 'about:blank', pendingHomeUrl: 'http://localhost:4317/products?sort=new#details' });
    expect(duplicateFrameRebindOps(doc, { kind: 'port', port: 5182 })).toEqual([
      { type: 'set-home-url', id: frame.id, homeUrl: 'http://localhost:5182/products?sort=new#details' },
    ]);
    const artifact = Object.values(doc.nodes).find((node) => node.kind === 'artifact');
    const originalArtifact = before.nodes.artifact;
    if (artifact?.kind !== 'artifact' || originalArtifact?.kind !== 'artifact') throw new Error('expected original and cloned artifact nodes');
    expect(artifact.content).toEqual(originalArtifact.content);
    const image = Object.values(doc.nodes).find((node) => node.kind === 'image');
    if (image?.kind !== 'image') throw new Error('expected cloned image node');
    expect(image.content.imageId).not.toBe(registered.image.id);
    clearWorkspaceImages(sourceCwd);
    expect(readImage(registered.image.id)).toBeNull();
    expect(readImage(image.content.imageId)?.bytes).toEqual(bytes);
  });
});
