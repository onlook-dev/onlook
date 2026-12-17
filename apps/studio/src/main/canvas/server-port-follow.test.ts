import { describe, expect, it } from 'bun:test';
import { MAX_CANVAS_OPS_PER_REQUEST, type BrowserNode, type CanvasDoc, type CanvasOpEntry, type PreviewClaim } from '@studio/events';
import { placeFirstFrame } from '../workspace/create-project.js';
import { createSetupPortMove } from '../project-setup/frames.js';
import { createServerPortFollow, type ApplyCanvasOps } from './authors.js';
import { applyOp, emptyCanvasDoc } from './document.js';

const worktreePath = '/workspaces/preview-project';

function pendingDoc(count = 2): CanvasDoc {
  const doc = emptyCanvasDoc('pending-preview');
  doc.pages.page = { id: 'page', name: 'Page', order: 0 };
  for (let index = 0; index < count; index += 1) {
    const id = `frame-${index}`;
    doc.nodes[id] = {
      id, pageId: 'page', kind: 'browser', name: id,
      x: 0, y: 0, width: 640, height: 480, order: index,
      content: {
        homeUrl: 'about:blank',
        pendingHomeUrl: index === 0 ? 'http://localhost:4317/' : `http://localhost:4317/products/${index}?sort=new#details`,
      },
    };
  }
  return doc;
}

function followHarness(initial: CanvasDoc, previewForPort?: (port: number) => PreviewClaim) {
  let doc = initial;
  let refuse = false;
  const queue: { run(): void; completed: Promise<unknown> }[] = [];
  const entries: CanvasOpEntry[] = [];
  const batches: number[] = [];
  const paths: (string | undefined)[] = [];
  const apply: ApplyCanvasOps = (author, resolve, path) => {
    const { promise: completed, resolve: answer } = Promise.withResolvers<unknown>();
    paths.push(path);
    queue.push({ completed, run: () => {
      const ops = resolve(doc);
      if ('reason' in ops) { answer({ ok: false, reason: ops.reason }); return; }
      if (refuse) { refuse = false; answer({ ok: false, reason: 'canvas closed' }); return; }
      expect(ops.length).toBeLessThanOrEqual(MAX_CANVAS_OPS_PER_REQUEST);
      batches.push(ops.length);
      const committed: CanvasOpEntry[] = [];
      for (const op of ops) {
        const result = applyOp(doc, op, { author, at: '2026-12-07T12:00:00.000Z' });
        if (!result.ok) throw new Error(result.reason);
        doc = result.doc;
        committed.push(result.entry);
        entries.push(result.entry);
      }
      answer({ ok: true, doc, entries: committed });
    } });
    return completed;
  };
  const releaseNext = async (): Promise<void> => {
    const step = queue.shift();
    if (step === undefined) throw new Error('expected a queued canvas write');
    step.run();
    await step.completed;
  };
  return {
    follow: createServerPortFollow(apply, worktreePath, previewForPort),
    doc: () => doc,
    entries,
    batches,
    paths,
    releaseNext,
    refuseNext: () => { refuse = true; },
    drain: async () => { while (queue.length > 0) await releaseNext(); },
  };
}

function homeOf(doc: CanvasDoc, id: string): BrowserNode['content'] {
  const node = doc.nodes[id];
  if (node?.kind !== 'browser') throw new Error('expected a browser Frame');
  return node.content;
}

describe('the production pending-Frame follower with a Preview URL', () => {
  it('follows an already placed named preview to a newer claim without losing its route', async () => {
    const harness = followHarness(pendingDoc(), (port) => ({ kind: 'detected', port, url: port === 5182
      ? 'https://previous.localhost/'
      : 'https://current.localhost/design?theme=dark#canvas' }));
    harness.follow.observed({ status: 'running', port: 5182 });
    await harness.drain();
    harness.follow.observed({ status: 'running', port: 6193 });
    await harness.drain();
    expect(homeOf(harness.doc(), 'frame-0')).toEqual({ homeUrl: 'https://current.localhost/design?theme=dark#canvas' });
    expect(homeOf(harness.doc(), 'frame-1')).toEqual({ homeUrl: 'https://current.localhost/products/1?sort=new#details' });
    expect(harness.entries).toHaveLength(4);
  });

  it('does not keep draining identical homes when only the preview navigation route changes', async () => {
    let url = 'https://preview.localhost/design?theme=dark#canvas';
    const harness = followHarness(pendingDoc(), (port) => ({ kind: 'manual', port, url }));
    harness.follow.observed({ status: 'running', port: 5182 });
    await harness.drain();
    url = 'https://preview.localhost/settings?theme=light#other';
    harness.follow.observed({ status: 'running', port: 5182 });
    await harness.drain();
    expect(homeOf(harness.doc(), 'frame-0')).toEqual({ homeUrl: 'https://preview.localhost/design?theme=dark#canvas' });
    expect(homeOf(harness.doc(), 'frame-1')).toEqual({ homeUrl: 'https://preview.localhost/products/1?sort=new#details' });
    expect(harness.entries).toHaveLength(2);
  });

  it('preserves an unrelated named proxy sharing an occupied child port during recovery and undo', async () => {
    let doc = emptyCanvasDoc('occupied-child-port');
    doc.pages.page = { id: 'page', name: 'Page', order: 0 };
    const box = { pageId: 'page', kind: 'browser' as const, x: 0, y: 0, width: 640, height: 480, order: 0 };
    doc.nodes = {
      app: { ...box, id: 'app', name: 'App', content: { homeUrl: 'http://localhost:5173/products?sort=new#details' } },
      proxy: { ...box, id: 'proxy', name: 'Proxy', content: { homeUrl: 'http://api.localhost:5173/settings' } },
    };
    const before = structuredClone(doc);
    const changed: string[] = [];
    const apply: ApplyCanvasOps = async (author, resolve, path) => {
      expect(path).toBe(worktreePath);
      const ops = resolve(doc);
      if ('reason' in ops) return { ok: false, reason: ops.reason };
      expect(ops.length).toBeLessThanOrEqual(MAX_CANVAS_OPS_PER_REQUEST);
      for (const op of ops) {
        const result = applyOp(doc, op, { author, at: '2026-12-07T12:00:00.000Z' });
        if (!result.ok) return result;
        if ('id' in op) changed.push(op.id);
        doc = result.doc;
      }
      return { ok: true };
    };
    const undo = await createSetupPortMove(apply)(worktreePath, 5173, 5182, new AbortController().signal);
    expect(homeOf(doc, 'app')).toEqual({ homeUrl: 'http://localhost:5182/products?sort=new#details' });
    expect(doc.nodes.proxy).toEqual(before.nodes.proxy);
    expect(changed).toEqual(['app']);

    await undo();
    expect(homeOf(doc, 'app')).toEqual({ homeUrl: 'http://localhost:5173/products?sort=new#details' });
    expect(doc.nodes.proxy).toEqual(before.nodes.proxy);
    expect(changed).toEqual(['app', 'app']);
  });

  it.each([
    'http://preview.localhost/design?theme=dark#canvas',
    'https://preview.localhost/design?theme=dark#canvas',
    'http://preview.localhost:8080/design?theme=dark#canvas',
    'https://preview.localhost:8443/design?theme=dark#canvas',
  ])('keeps the full root preview and existing routes before setup placement: %s', async (previewUrl) => {
    const harness = followHarness(pendingDoc(), (port) => ({ kind: 'manual', port, url: previewUrl }));
    harness.follow.observed({ status: 'running', port: 5182 });
    await harness.drain();

    expect(homeOf(harness.doc(), 'frame-0')).toEqual({ homeUrl: previewUrl });
    expect(homeOf(harness.doc(), 'frame-1')).toEqual({ homeUrl: `${new URL(previewUrl).origin}/products/1?sort=new#details` });
    expect(harness.entries).toHaveLength(2);
    expect(harness.entries.every((entry) => entry.author === 'system')).toBe(true);
    expect(harness.paths.every((path) => path === worktreePath)).toBe(true);

    const placed = await placeFirstFrame(async (resolve) => {
      expect(resolve(harness.doc())).toEqual({ reason: 'already framed' });
      return { ok: false, reason: 'already framed' };
    }, { kind: 'manual', port: 5182, url: previewUrl });
    expect(placed.kind).toBe('already-shown');
    expect(homeOf(harness.doc(), 'frame-0')).toEqual({ homeUrl: previewUrl });
    expect(homeOf(harness.doc(), 'frame-1')).toEqual({ homeUrl: `${new URL(previewUrl).origin}/products/1?sort=new#details` });
  });

  it('uses the latest resolved claim inside the queued write, not its stale observation', async () => {
    const resolvedPorts: number[] = [];
    const harness = followHarness(pendingDoc(), (port) => {
      resolvedPorts.push(port);
      return { kind: 'manual', port, url: port === 5182
        ? 'https://previous.localhost/old?theme=light#old'
        : 'https://preview.localhost:8443/design?theme=dark#canvas' };
    });
    harness.follow.observed({ status: 'running', port: 5182 });
    harness.follow.observed({ status: 'running', port: 6193 });
    expect(resolvedPorts).toEqual([5182, 6193]);
    await harness.drain();

    expect(resolvedPorts).toEqual([5182, 6193]);
    expect(homeOf(harness.doc(), 'frame-0')).toEqual({ homeUrl: 'https://preview.localhost:8443/design?theme=dark#canvas' });
    expect(homeOf(harness.doc(), 'frame-1')).toEqual({ homeUrl: 'https://preview.localhost:8443/products/1?sort=new#details' });
    expect(harness.entries).toHaveLength(2);
  });

  it('keeps preview-aware draining bounded when a newer child port arrives between batches', async () => {
    const previewUrl = 'https://preview.localhost/design?theme=dark#canvas';
    const resolvedPorts: number[] = [];
    const harness = followHarness(pendingDoc(1001), (port) => {
      resolvedPorts.push(port);
      return { kind: 'detected', port, url: previewUrl };
    });
    harness.follow.observed({ status: 'running', port: 5182 });
    await harness.releaseNext();
    expect(harness.entries).toHaveLength(1000);
    harness.follow.observed({ status: 'running', port: 6193 });
    await harness.drain();

    expect(resolvedPorts[0]).toBe(5182);
    expect(resolvedPorts.slice(1).every((port) => port === 6193)).toBe(true);
    expect(harness.batches.filter((size) => size > 0)).toEqual([1000, 1]);
    expect(harness.entries).toHaveLength(1001);
    expect(homeOf(harness.doc(), 'frame-0')).toEqual({ homeUrl: previewUrl });
    for (let index = 1; index < 1001; index += 1) {
      expect(homeOf(harness.doc(), `frame-${index}`)).toEqual({ homeUrl: `https://preview.localhost/products/${index}?sort=new#details` });
    }
  });

  it('retains pending homes after a refused write and uses the current preview on retry', async () => {
    let previewUrl = 'https://previous.localhost/old';
    const harness = followHarness(pendingDoc(), (port) => ({ kind: 'manual', port, url: previewUrl }));
    harness.refuseNext();
    harness.follow.observed({ status: 'running', port: 5182 });
    await harness.drain();
    expect(harness.entries).toHaveLength(0);
    expect(homeOf(harness.doc(), 'frame-0').pendingHomeUrl).toBe('http://localhost:4317/');

    previewUrl = 'https://preview.localhost/design?theme=dark#canvas';
    harness.follow.observed({ status: 'running', port: 5182 });
    await harness.drain();
    expect(homeOf(harness.doc(), 'frame-0')).toEqual({ homeUrl: previewUrl });
    expect(homeOf(harness.doc(), 'frame-1')).toEqual({ homeUrl: 'https://preview.localhost/products/1?sort=new#details' });
    expect(harness.entries).toHaveLength(2);
  });

  it('leaves port-only following unchanged when the observed server has no Preview URL', async () => {
    const harness = followHarness(pendingDoc());
    harness.follow.observed({ status: 'starting', port: 5182 });
    harness.follow.observed({ status: 'running' });
    expect(harness.paths).toEqual([]);
    harness.follow.observed({ status: 'running', port: 5182 });
    await harness.drain();
    harness.follow.observed({ status: 'running', port: 6193 });
    await harness.drain();

    expect(homeOf(harness.doc(), 'frame-0')).toEqual({ homeUrl: 'http://localhost:6193/' });
    expect(homeOf(harness.doc(), 'frame-1')).toEqual({ homeUrl: 'http://localhost:6193/products/1?sort=new#details' });
  });
});
