import { expect, it } from 'bun:test';
import { artifactPageUrl, type ArtifactManifest } from '@studio/events';
import { artifactRenderQueue, createArtifactRenderQueue, offscreenRenderQueue } from './render-queue.js';
import { createArtifactPickHandler } from './pick.js';
import { createArtifactTextHandlers, type ArtifactTextNode } from './text.js';
import { ARTIFACT_TEXT_WORLD } from './text-guest.js';
import { withArtifactRenderDeadline } from './render-deadline.js';
import { ARTIFACT_RENDER_QUEUE_LIMIT } from './preview-cache.js';

it('serializes preview and PDF demand through one renderer, releasing it on errors', async () => {
  const queue = createArtifactRenderQueue(1);
  const releases: (() => void)[] = [];
  let active = 0;
  let peak = 0;
  const jobs = Array.from({ length: 5 }, (_, index) => queue.run(() => true, async () => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise<void>((resolve) => releases.push(resolve));
    active -= 1;
    if (index === 1) throw new Error('printing refused');
    return index;
  }).catch(() => -1));
  expect(releases).toHaveLength(1);
  for (let index = 0; index < 5; index += 1) {
    releases[index]();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  expect(await Promise.all(jobs)).toEqual([0, -1, 2, 3, 4]);
  expect(peak).toBe(1);
});

it('preserves two concurrent interactive slots and queues further work', async () => {
  const queue = createArtifactRenderQueue();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const started: number[] = [];
  const jobs = [0, 1, 2].map((index) => queue.run(() => true, async () => { started.push(index); await held; }));
  expect(started).toEqual([0, 1]);
  release();
  await Promise.all(jobs);
  expect(started).toEqual([0, 1, 2]);
});

it.each([1, 2] as const)('bounds waiting owners and releases all %s running slots after failures', async (concurrency) => {
  const queue = createArtifactRenderQueue(concurrency);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let started = 0;
  const jobs = Array.from({ length: ARTIFACT_RENDER_QUEUE_LIMIT + concurrency }, () => queue.run(() => true, async () => {
    started += 1;
    await held;
    throw new Error('renderer failed');
  }).catch(() => 'failed'));
  try {
    expect(started).toBe(concurrency);
    await expect(queue.run(() => true, async () => 'overflow')).rejects.toThrow('queue full');
  } finally { release(); }
  expect(await Promise.all(jobs)).toEqual(Array.from({ length: jobs.length }, () => 'failed'));
  expect(await queue.run(() => true, async () => 'next owner')).toBe('next owner');
});

it('completes visible guest picks and text preparation while an offscreen export is held', async () => {
  const artifactId = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
  const pagePath = 'pages/index.html';
  const frame = {} as Electron.WebFrameMain;
  const sender = { id: 1, mainFrame: frame, isDestroyed: () => false } as Electron.WebContents;
  const event = { sender, senderFrame: frame };
  const session = {} as Electron.Session;
  const node: ArtifactTextNode = {
    docId: 'doc', updatedAt: 'one', pagePath,
    node: { kind: 'sample', id: 'node', pageId: 'page', name: '', x: 0, y: 0, width: 480, height: 640, order: 0, content: { sampleId: artifactId, title: 'Idea', pagePath } },
  };
  const selected = {
    domPath: 'html:nth-of-type(1)>body:nth-of-type(1)>p:nth-of-type(1)', text: 'Hello',
    rect: { x: 14, y: 24, width: 70, height: 24 },
    style: { fontFamily: 'Inter', fontSize: '16px', fontWeight: '400', lineHeight: '24px', letterSpacing: 'normal', textAlign: 'left', color: 'black', backgroundColor: 'white' },
  };
  const executed: number[] = [];
  const guest = {
    id: 2, isDestroyed: () => false, hostWebContents: sender, session,
    getURL: () => artifactPageUrl(artifactId, pagePath), getType: () => 'webview',
    executeJavaScriptInIsolatedWorld: async (world: number) => { executed.push(world); return world === ARTIFACT_TEXT_WORLD ? selected : null; },
  } as unknown as Electron.WebContents;
  const shared = { renderers: () => [sender], guest: () => guest, session: () => session, revision: () => 0 };
  const pick = createArtifactPickHandler({ ...shared, node: async () => ({ ...node.node, artifactUpdatedAt: 'one' }) });
  const manifest: ArtifactManifest = { schemaVersion: 1, minReaderVersion: 1, id: artifactId, title: 'Idea', createdAt: 'one', updatedAt: 'one', pages: [{ path: pagePath, name: 'Home' }], provenance: { madeIn: 'onlook' } };
  const text = createArtifactTextHandlers({
    ...shared, scope: () => 'workspace', node: async () => node, boundGuest: () => guest,
    projectNames: () => [], changed: () => {},
    store: {
      read: async () => ({ outcome: 'resolved', manifest, readOnly: false }),
      readFiles: async () => ({ pages: manifest.pages, files: [{ path: pagePath, bytes: Buffer.from('<p>Hello</p>') }] }),
      writeFiles: async () => ({ ok: true }),
    },
  });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let exportDone = false;
  const exporting = offscreenRenderQueue.run(() => true, async () => { await held; exportDone = true; });
  let nextExportStarted = false;
  const nextExport = offscreenRenderQueue.run(() => true, async () => { nextExportStarted = true; });
  const request = { nodeId: 'node', guestId: 2, updatedAt: 'one', point: { x: 20, y: 30 } };
  const interactive = Promise.all([pick(event, request), text.prepare(event, request)]);
  try {
    const [picked, prepared] = await withArtifactRenderDeadline(interactive, 250);
    expect(picked.outcome).toBe('none');
    expect(prepared.outcome).toBe('editable');
    expect(executed).toContain(999);
    expect(executed).toContain(ARTIFACT_TEXT_WORLD);
    expect(exportDone).toBe(false);
    expect(nextExportStarted).toBe(false);
    expect(await artifactRenderQueue.run(() => true, async () => 'interactive')).toBe('interactive');
  } finally {
    release();
    await Promise.all([exporting, nextExport, interactive]);
  }
});

it('does not open queued contents when its renderer or revision has gone away', async () => {
  const queue = createArtifactRenderQueue();
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const first = queue.run(() => true, () => wait);
  const second = queue.run(() => true, () => wait);
  let wanted = true;
  let opened = false;
  const canceled = queue.run(() => wanted, async () => { opened = true; });
  const observed = canceled.then(() => '', (error: Error) => error.message);
  wanted = false;
  release();
  await Promise.all([first, second]);
  expect(await observed).toContain('canceled');
  expect(opened).toBe(false);
});
