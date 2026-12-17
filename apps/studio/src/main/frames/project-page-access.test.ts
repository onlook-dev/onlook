import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import type { BrowserNode, MirroredFrame } from '@studio/events';
import { cleanupTempFixtures, makeStateRoot, makeWorkspaceRoot, restoreWorkspaceRoot } from '@studio/fixtures';
import { evaluateInGuest, readGuestPageError } from '../canvas/cdp.js';
import { readPageErrors } from '../canvas/page-error.js';
import { resolveThroughMap, sidecarUrlOf } from '../code/mapper/sources.js';
import { initializeProjectSetup, projectSetupService, resetProjectSetupForTesting } from '../project-setup/service.js';
import { setupState } from '../project-setup/state.js';
import { createServerEntry, previewHeldByOtherProject, projectClaimsPage, projectOwnsPage, recordPortMeasurement, resetServerBookCache, serverBookEntries } from '../server/book.js';
import { views } from '../tabs/views.js';
import { frameBindings } from './bindings.js';
import { frameCaptureAllows, registerFrameCapture } from './capture.js';
import { framesSession } from './partition.js';
import { installFrameRequestGuard } from './requests.js';

const previousStateRoot = process.env['STUDIO_STATE_ROOT'];
const owner = { id: 72_001 } as Electron.WebContents;
const otherOwner = { id: 72_002 } as Electron.WebContents;

beforeEach(() => {
  process.env['STUDIO_STATE_ROOT'] = makeStateRoot({ name: 'project-page-access' });
  process.env['STUDIO_WORKSPACE_ROOT'] = makeWorkspaceRoot({ name: 'project-page-access' });
  resetServerBookCache();
  setupState.reset();
  resetProjectSetupForTesting();
  initializeProjectSetup({ env: async () => ({}), report: async () => undefined, previewBlocked: previewHeldByOtherProject });
});

afterEach(() => {
  for (const view of [owner, otherOwner]) {
    frameBindings.forget(view);
    views.unregister(view.id);
  }
  resetServerBookCache();
  setupState.reset();
  resetProjectSetupForTesting();
  if (previousStateRoot === undefined) delete process.env['STUDIO_STATE_ROOT'];
  else process.env['STUDIO_STATE_ROOT'] = previousStateRoot;
  restoreWorkspaceRoot();
});

afterAll(cleanupTempFixtures);

function project(name: string, previewUrl: string, port: number, view: Electron.WebContents): string {
  const cwd = join(process.env['STUDIO_WORKSPACE_ROOT']!, name);
  mkdirSync(cwd, { recursive: true });
  expect(projectSetupService().save(cwd, {
    prepare: '', install: { script: '', inputs: [], outputs: [] },
    servers: [{ id: 'web', cwd: '.', start: 'bun dev', port, previewUrl }],
  }, null).ok).toBe(true);
  createServerEntry(cwd, { folder: cwd, port, ownership: 'users-own' });
  views.register(view.id, cwd, { send: () => undefined });
  return cwd;
}

function guestAt(initialUrl: string, host = owner) {
  let url = initialUrl;
  let attached = false;
  const reads = { evaluations: 0, errors: 0 };
  const guest = {
    id: 72_003,
    hostWebContents: host,
    session: framesSession(),
    isDestroyed: () => false,
    getType: () => 'webview',
    getURL: () => url,
    debugger: {
      isAttached: () => attached,
      attach: () => { attached = true; },
      detach: () => { attached = false; },
      sendCommand: async () => { reads.evaluations += 1; return { result: { value: 1 } }; },
    },
    executeJavaScriptInIsolatedWorld: async () => {
      reads.errors += 1;
      return { overlay: { source: 'vite', message: 'Build failed' } };
    },
  } as unknown as Electron.WebContents;
  return { guest, reads, navigate: (next: string) => { url = next; } };
}

function frameAt(url: string, webContentsId: number): MirroredFrame {
  return { id: 'frame', currentUrl: url, health: 'live', title: '', webContentsId, console: [], errorCount: 0 };
}

it.each(['https://preview.example.test', 'https://web.localhost'])('uses stored claims at every own-page access gate for %s', async (origin) => {
  const cwd = project('project-a', `${origin}/initial`, 4317, owner);
  project('project-b', 'https://other.example.test/', 4318, otherOwner);
  const currentUrl = `${origin}/design?theme=dark`;
  const { guest, reads, navigate } = guestAt(currentUrl);
  const command = { frameId: 'frame', webContentsId: guest.id, guests: () => guest, localOnly: true };
  const ownsPage = (url: string): boolean => projectOwnsPage(cwd, url);
  const fetched: string[] = [];
  const map = JSON.stringify({ version: 3, sources: ['src/Hero.jsx'], names: [], mappings: ';;;;UACI' });
  const sources = {
    ownsPage,
    fetchText: async (url: string) => {
      fetched.push(url);
      return url.endsWith('.map') ? map : '//# sourceMappingURL=Hero.jsx.map';
    },
  };
  expect(await evaluateInGuest(command, '1')).toEqual({ ok: true, value: '1' });
  expect(await readGuestPageError(command)).toEqual({ read: true, reading: { overlay: { source: 'vite', message: 'Build failed' } } });
  expect((await readPageErrors([frameAt(currentUrl, guest.id)], () => readGuestPageError(command), { ownsPage })).get('frame')).toEqual({ source: 'vite', message: 'Build failed' });
  expect(await resolveThroughMap(sources, { url: `${origin}/src/Hero.jsx`, line: 5, column: 11 })).toEqual({ path: 'src/Hero.jsx', line: 2, column: 5 });
  expect(fetched).toEqual([`${origin}/src/Hero.jsx`, `${origin}/src/Hero.jsx.map`]);

  for (const unclaimed of ['https://unclaimed.example.test', 'https://unclaimed.localhost', 'http://unclaimed.localhost:4317', 'https://other.example.test']) {
    navigate(`${unclaimed}/design`);
    expect((await evaluateInGuest(command, '1')).ok).toBe(false);
    expect(await readGuestPageError(command)).toEqual({ read: false, why: 'unaddressable' });
    expect((await readPageErrors([frameAt(guest.getURL(), guest.id)], () => { throw new Error('unclaimed page read'); }, { ownsPage })).size).toBe(0);
    expect(await resolveThroughMap(sources, { url: `${unclaimed}/src/Hero.jsx`, line: 5, column: 11 })).toBeNull();
    expect(sidecarUrlOf('Hero.map', `${unclaimed}/src/Hero.jsx`, ownsPage)).toBeNull();
  }
  expect(reads).toEqual({ evaluations: 1, errors: 2 });
  expect(fetched).toHaveLength(2);

  for (const url of ['http://localhost:4317/design', 'https://127.0.0.1/', 'http://[::1]:4317/', 'http://0.0.0.0:4317/']) {
    navigate(url);
    expect(await evaluateInGuest(command, '1')).toEqual({ ok: true, value: '1' });
    expect((await readGuestPageError(command)).read).toBe(true);
    expect((await readPageErrors([frameAt(url, guest.id)], () => readGuestPageError(command), { ownsPage })).has('frame')).toBe(true);
    expect(await resolveThroughMap(sources, { url: `${new URL(url).origin}/src/Hero.jsx`, line: 5, column: 11 })).not.toBeNull();
  }
});

it('keeps source-map sidecars on the module origin even when both origins belong to the project', () => {
  const cwd = project('project-a', 'https://preview.example.test/', 4317, owner);
  const nested = join(cwd, 'other');
  mkdirSync(nested);
  const saved = setupState.read(cwd).saved!;
  expect(projectSetupService().save(cwd, {
    ...saved.definition,
    servers: [...saved.definition.servers, { id: 'other', cwd: 'other', start: 'bun dev', port: 4318, previewUrl: 'https://other.example.test/' }],
  }, saved.revision).ok).toBe(true);
  createServerEntry(cwd, { folder: nested, port: 4318, ownership: 'users-own' });
  const ownsPage = (url: string): boolean => projectOwnsPage(cwd, url);
  expect(ownsPage('https://other.example.test/Hero.map')).toBe(true);
  expect(sidecarUrlOf('https://other.example.test/Hero.map', 'https://preview.example.test/Hero.jsx', ownsPage)).toBeNull();
});

it.each(['https://preview.example.test', 'https://web.localhost'])('denies reads of an already-loaded named conflict while retaining navigation guards for %s', async (origin) => {
  const holder = project('project-a', `${origin}/initial`, 4317, owner);
  const cwd = project('project-b', `${origin}/initial`, 4318, otherOwner);
  const currentUrl = `${origin}/design?theme=dark`;
  const { guest, reads } = guestAt(currentUrl, otherOwner);
  const command = { frameId: 'frame', webContentsId: guest.id, guests: () => guest, localOnly: true };
  const ownsPage = (url: string): boolean => projectOwnsPage(cwd, url);
  const node: BrowserNode = { id: 'frame', pageId: 'page', name: 'Frame', kind: 'browser', x: 0, y: 0, width: 800, height: 600, order: 0, content: { homeUrl: currentUrl } };
  expect(await evaluateInGuest(command, '1')).toEqual({ ok: true, value: '1' });
  expect((await readGuestPageError(command)).read).toBe(true);
  const beforeConflict = { ...reads };
  const entry = serverBookEntries(holder)[0]!;
  recordPortMeasurement(holder, entry.id, 4317, 'live');

  let beforeRequest: Parameters<Electron.WebRequest['onBeforeRequest']>[0];
  const session = { webRequest: { onBeforeRequest: (_filter: unknown, listener: typeof beforeRequest) => { beforeRequest = listener; } } } as unknown as Electron.Session;
  installFrameRequestGuard(session, (id) => id === guest.id ? guest : undefined, (contents, url) => frameBindings.allowsNavigation(contents, url));
  const request = (url: string) => {
    let result: Electron.CallbackResponse | undefined;
    beforeRequest!({ url, resourceType: 'mainFrame', webContentsId: guest.id } as Electron.OnBeforeRequestListenerDetails, (response) => { result = response; });
    return result;
  };
  const sources = {
    ownsPage,
    fetchText: async () => { throw new Error('Conflicting pages must not fetch source text'); },
  };
  const release = registerFrameCapture(guest, { id: 'capture', worktreePath: cwd, signal: new AbortController().signal });
  try {
    for (const phase of ['active', 'conflict'] as const) {
      if (phase === 'conflict') projectSetupService().admitPreview(cwd, 4318, cwd);
      expect(projectSetupService().read(cwd).previews?.['web']?.kind).toBe(phase === 'active' ? 'manual' : 'conflict');
      expect(projectClaimsPage(cwd, currentUrl)).toBe(true);
      expect(projectOwnsPage(cwd, currentUrl)).toBe(false);
      expect((await evaluateInGuest(command, '1')).ok).toBe(false);
      expect(await readGuestPageError(command)).toEqual({ read: false, why: 'unaddressable' });
      expect((await readPageErrors([frameAt(currentUrl, guest.id)], () => { throw new Error('Conflicting pages must not read page errors'); }, { ownsPage })).size).toBe(0);
      expect(await resolveThroughMap(sources, { url: `${origin}/src/Hero.jsx`, line: 5, column: 11 })).toBeNull();
      expect(sidecarUrlOf('Hero.map', `${origin}/src/Hero.jsx`, ownsPage)).toBeNull();
      expect(frameBindings.issue(otherOwner, 'doc', node, currentUrl)).toBeUndefined();
      expect(frameBindings.prepare(otherOwner, {}, { src: currentUrl })).toBe(false);
      expect(frameBindings.allowsNavigation(guest, currentUrl)).toBe(false);
      expect(request(currentUrl)).toEqual({ cancel: true });
      expect(frameCaptureAllows(guest, currentUrl)).toBe(false);
      expect(reads).toEqual(beforeConflict);
    }

    for (const url of ['https://unclaimed.example.test/design', 'https://unclaimed.localhost/design', 'http://unclaimed.localhost:4317/design']) {
      expect(projectClaimsPage(cwd, url)).toBe(false);
      expect(projectOwnsPage(cwd, url)).toBe(false);
      expect(frameBindings.issue(otherOwner, 'doc', node, url)).toStartWith('about:blank#studio-frame-attach=');
      expect(frameBindings.prepare(otherOwner, {}, { src: url })).toBe(true);
      expect(frameBindings.allowsNavigation(guest, url)).toBe(true);
      expect(request(url)).toEqual({});
      expect(frameCaptureAllows(guest, url)).toBe(true);
    }
  } finally {
    release();
  }
});

it.each(['https://preview.example.test', 'https://web.localhost'])('allows external navigation before cross-project scans but guards own previews and loopback for %s', (origin) => {
  const firstProject = project('project-a', `${origin}/initial`, 4317, owner);
  project('project-b', 'https://other.example.test/', 4318, otherOwner);
  const cwd = views.workspaceOf(otherOwner.id)!;
  const entry = serverBookEntries(firstProject)[0]!;
  recordPortMeasurement(firstProject, entry.id, 4317, 'live');
  const { guest } = guestAt('https://other.example.test/', otherOwner);
  const node: BrowserNode = { id: 'frame', pageId: 'page', name: 'Frame', kind: 'browser', x: 0, y: 0, width: 800, height: 600, order: 0, content: { homeUrl: `${origin}/design` } };
  expect(frameBindings.issue(owner, 'doc', node, node.content.homeUrl)).toStartWith('about:blank#studio-frame-attach=');

  let beforeRequest: Parameters<Electron.WebRequest['onBeforeRequest']>[0];
  const session = { webRequest: { onBeforeRequest: (_filter: unknown, listener: typeof beforeRequest) => { beforeRequest = listener; } } } as unknown as Electron.Session;
  installFrameRequestGuard(session, (id) => id === guest.id ? guest : undefined, (contents, url) => frameBindings.allowsNavigation(contents, url));
  const request = (url: string, resourceType = 'mainFrame') => {
    let result: Electron.CallbackResponse | undefined;
    beforeRequest!({ url, resourceType, webContentsId: guest.id } as Electron.OnBeforeRequestListenerDetails, (response) => { result = response; });
    return result;
  };
  const service = projectSetupService();
  const resolve = service.resolvePreview.bind(service);
  const resolvePreview = spyOn(service, 'resolvePreview').mockImplementation((projectCwd, port, folder) => {
    if (projectCwd !== cwd) throw new Error('External navigation must not resolve foreign previews');
    return resolve(projectCwd, port, folder);
  });
  try {
    for (const url of [node.content.homeUrl, 'https://unclaimed.example.test/design', 'https://unclaimed.localhost/design', 'http://unclaimed.localhost:4317/design']) {
      expect(projectOwnsPage(cwd, url)).toBe(false);
      expect(frameBindings.issue(otherOwner, 'doc', node, url)).toStartWith('about:blank#studio-frame-attach=');
      expect(frameBindings.prepare(otherOwner, {}, { src: url })).toBe(true);
      expect(frameBindings.allowsNavigation(guest, url)).toBe(true);
      expect(request(url)).toEqual({});
    }
    resolvePreview.mockImplementation(resolve);

    for (const [url, allowed] of [
      ['https://other.example.test/design', true],
      ['http://localhost:4317/design', false],
      ['http://localhost:4318/design', true],
    ] as const) {
      expect(projectOwnsPage(cwd, url)).toBe(true);
      const lease = frameBindings.issue(otherOwner, 'doc', node, url);
      if (allowed) expect(lease).toStartWith('about:blank#studio-frame-attach=');
      else expect(lease).toBeUndefined();
      expect(frameBindings.prepare(otherOwner, {}, { src: url })).toBe(allowed);
      expect(frameBindings.allowsNavigation(guest, url)).toBe(allowed);
      expect(request(url)).toEqual({ cancel: !allowed });
    }
    resolvePreview.mockImplementation(() => { throw new Error('Subresources must not resolve previews'); });
    expect(request(node.content.homeUrl, 'script')).toEqual({});
  } finally {
    resolvePreview.mockRestore();
  }
});
