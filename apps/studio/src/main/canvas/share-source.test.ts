import { afterEach, expect, it, mock, spyOn } from 'bun:test';
import type { CanvasDoc } from '@studio/events';
import * as artifactExport from '../artifacts/export.js';
import * as projectScope from '../ipc/project-scope.js';
import * as host from './host.js';
import * as preview from './share-preview.js';
import { canvasShareSource } from './share-source.js';

afterEach(() => mock.restore());

function fixture() {
  const node = {
    id: 'sample', pageId: 'page', kind: 'sample', name: 'Sample', x: 0, y: 0, width: 640, height: 400, order: 0,
    content: { sampleId: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', title: 'Sample' },
  } as const;
  const doc: CanvasDoc = { schemaVersion: 1, docId: 'doc', revision: 1, pages: {}, nodes: { sample: node } };
  const owner = new AbortController();
  const operation = new AbortController();
  const sender = { id: 1, isDestroyed: () => false } as Electron.WebContents;
  spyOn(projectScope, 'senderProject').mockReturnValue({ root: '/project' } as NonNullable<ReturnType<typeof projectScope.senderProject>>);
  spyOn(host, 'snapshotOf').mockResolvedValue({ doc });
  const read = spyOn(artifactExport, 'shareArtifact').mockResolvedValue({ ok: true, html: '<h1>Before</h1>', title: 'Sample', findings: [] });
  const firstImage = Uint8Array.of(1);
  const render = spyOn(preview, 'captureSharePreview').mockResolvedValue(firstImage);
  const source = canvasShareSource(sender, '/project', doc.docId, node, owner.signal);
  return { doc, operation, owner, source, firstImage, read, render, capture: () => source.capture(operation.signal) };
}

it('captures publish and update previews from each returned HTML snapshot, not during revision checks', async () => {
  const { capture, source, read, render, firstImage } = fixture();
  const revision = await source.revision();
  expect(render).not.toHaveBeenCalled();
  expect(await capture()).toMatchObject({ ok: true, revision, html: '<h1>Before</h1>', previewJpeg: firstImage });
  const secondImage = Uint8Array.of(2);
  read.mockResolvedValue({ ok: true, html: '<h1>After</h1>', title: 'Sample', findings: [] });
  render.mockResolvedValue(secondImage);
  expect(await capture()).toMatchObject({ ok: true, html: '<h1>After</h1>', previewJpeg: secondImage });
  expect(render.mock.calls.map(([html]) => html)).toEqual(['<h1>Before</h1>', '<h1>After</h1>']);
});

it('keeps the HTML share if preview rendering fails and skips rendering a refused snapshot', async () => {
  const { capture, render, read } = fixture();
  render.mockRejectedValue(new Error('preview unavailable'));
  const result = await capture();
  expect(result).toMatchObject({ ok: true, html: '<h1>Before</h1>' });
  expect(result).not.toHaveProperty('previewJpeg');
  read.mockResolvedValue({ ok: false, reason: 'privacy' });
  expect(await capture()).toEqual({ ok: false, reason: 'unavailable' });
  expect(render).toHaveBeenCalledTimes(1);
});

it.each(['operation', 'owner', 'target'] as const)('discards a cancelled or superseded preview (%s)', async invalidated => {
  const test = fixture();
  const started = Promise.withResolvers<AbortSignal>();
  const rendered = Promise.withResolvers<Uint8Array>();
  test.render.mockImplementation((_html, _kind, signal) => { started.resolve(signal); return rendered.promise; });
  const pending = test.capture();
  const signal = await started.promise;
  if (invalidated === 'target') delete test.doc.nodes['sample'];
  else {
    test[invalidated].abort();
    expect(signal.aborted).toBe(true);
  }
  rendered.resolve(test.firstImage);
  expect(await pending).toEqual({ ok: false, reason: 'stale' });
});
