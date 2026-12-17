import { afterAll, afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ipcMain, webContents } from 'electron';
import { IPC_EMIT, IPC_INVOKE, IPC_SEND, type ComposerDraft, type ShareSnapshot } from '@studio/events';
import { protectAppContents, setViewSource } from '../window/host.js';
import { views, workspaceOf } from '../tabs/views.js';
import { registerLocationHandlers } from '../location/index.js';
import { flushComposerDrafts, registerDraftsHandlers } from '../drafts/index.js';
import { forgetComposerDraft, readComposerDraft, writeComposerDraft, resetComposerDraftsCache } from '../drafts/state.js';
import { canvasDocIdFor, resetCanvasRegistryCache } from '../canvas/registry.js';
import { registerCanvasHandlers } from '../canvas/index.js';
import { readCanvasPageCameras } from '../canvas/camera.js';
import { frameMirror, installFrameMirror } from '../canvas/mirror.js';
import { resetWorkspaceCache } from '../workspace/store.js';
import { registerAgentHost, disposeAgentHost } from '../agent-host/index.js';
import { registerCodeHandlers } from '../code/index.js';
import * as canvasHost from '../canvas/host.js';
import { canvasSharingChanged, setCanvasSharing } from '../cloud/share.js';

const invokes = new Map<string, Parameters<typeof ipcMain.handle>[1]>();
const sends = new Map<string, Parameters<typeof ipcMain.on>[1]>();
const invokeRegistration = spyOn(ipcMain, 'handle').mockImplementation((channel, listener) => { invokes.set(channel, listener); });
const sendRegistration = spyOn(ipcMain, 'on').mockImplementation((channel, listener) => { sends.set(channel, listener); return ipcMain; });
const tab = Object.assign(new EventEmitter(), { id: 81, mainFrame: {}, isDestroyed: () => false, isCrashed: () => false, send: () => {} }) as unknown as Electron.WebContents;
const event = { sender: tab, senderFrame: tab.mainFrame } as Electron.IpcMainInvokeEvent;
const sendEvent = event as Electron.IpcMainEvent;
const savedState = process.env['STUDIO_STATE_ROOT'];
const savedWorkspaces = process.env['STUDIO_WORKSPACE_ROOT'];
let own: string;
let other: string;
beforeEach(() => {
  process.env['STUDIO_STATE_ROOT'] = mkdtempSync(join(tmpdir(), 'project-ipc-state-'));
  process.env['STUDIO_WORKSPACE_ROOT'] = mkdtempSync(join(tmpdir(), 'project-ipc-registry-'));
  own = realpathSync(mkdtempSync(join(tmpdir(), 'project-ipc-own-')));
  other = realpathSync(mkdtempSync(join(tmpdir(), 'project-ipc-other-')));
  resetWorkspaceCache(); resetCanvasRegistryCache(); resetComposerDraftsCache();
  views.register(tab.id, own, { send: () => {} });
  setViewSource({ active: () => tab, all: () => [tab] });
});
afterEach(() => {
  views.unregister(tab.id); setViewSource(undefined);
  if (savedState === undefined) delete process.env['STUDIO_STATE_ROOT']; else process.env['STUDIO_STATE_ROOT'] = savedState;
  if (savedWorkspaces === undefined) delete process.env['STUDIO_WORKSPACE_ROOT']; else process.env['STUDIO_WORKSPACE_ROOT'] = savedWorkspaces;
  resetWorkspaceCache(); resetCanvasRegistryCache(); resetComposerDraftsCache();
});
afterAll(() => { invokeRegistration.mockRestore(); sendRegistration.mockRestore(); });

test('publication Project selection cannot authorize an unregistered filesystem root', async () => {
  registerLocationHandlers();
  const pending = invokes.get(IPC_INVOKE.locationSet)!(event, { kind: 'project', workspacePath: other, repoIdentity: 'unregistered' });
  const selected = workspaceOf(tab.id);
  await pending;
  expect(selected).toBe(own);
});

test('publication agent startup cannot repoint a Tab to an unregistered filesystem root', async () => {
  registerAgentHost({ isDev: false });
  try {
    expect(await invokes.get(IPC_INVOKE.agentCommand)!(event, { type: 'session.start', cwd: other })).toEqual({ accepted: false });
    expect(workspaceOf(tab.id)).toBe(own);
  } finally {
    await disposeAgentHost();
  }
});

for (const provider of ['figma', 'mobbin'] as const) {
  test(`publication IPC guards merged ${provider} Connector commands and keeps the asking Project`, async () => {
    const host = registerAgentHost({ isDev: false });
    const command = spyOn(host, 'command').mockResolvedValue({ accepted: true });
    const guest = { id: 83, mainFrame: {}, isDestroyed: () => false };
    const chrome = Object.assign(new EventEmitter(), { id: 82, mainFrame: {}, isDestroyed: () => false, setWindowOpenHandler: () => {} }) as unknown as Electron.WebContents;
    protectAppContents(chrome, { role: 'chrome' });
    setViewSource({ active: () => tab, all: () => [tab, chrome] });
    const payload = { type: 'connectors.add', provider, cwd: other };
    try {
      const invoke = invokes.get(IPC_INVOKE.agentCommand)!;
      for (const request of [
        { sender: guest, senderFrame: guest.mainFrame },
        { sender: tab, senderFrame: {} },
        { sender: chrome, senderFrame: chrome.mainFrame },
      ]) {
        await expect(Promise.resolve().then(() => invoke(request as Electron.IpcMainInvokeEvent, payload))).rejects.toThrow(
          request.sender === chrome ? 'Onlook IPC is not available to this view' : 'Onlook requires a Studio Tab',
        );
      }
      expect(command).not.toHaveBeenCalled();
      expect(await invoke(event, payload)).toEqual({ accepted: true });
      expect(command).toHaveBeenCalledTimes(1);
      expect(command).toHaveBeenCalledWith(payload, own);
      expect(workspaceOf(tab.id)).toBe(own);
    } finally {
      command.mockRestore();
      await disposeAgentHost();
    }
  });
}

test('publication Code mapping refuses another Project Canvas document', async () => {
  registerCodeHandlers();
  for (const channel of [IPC_INVOKE.codeIdentify, IPC_INVOKE.codeComponentMap, IPC_INVOKE.codeMap]) {
    expect(await invokes.get(channel)!(event, { docId: canvasDocIdFor(other), frameId: 'foreign' })).toEqual({ ok: false, decline: 'unaddressable' });
  }
});

test('publication drafts refuse another Project text and writes', async () => {
  const prepared: string[] = [];
  registerDraftsHandlers((cwd) => { prepared.push(cwd); });
  writeComposerDraft(other, { text: 'foreign draft', images: [] });
  expect(await invokes.get(IPC_INVOKE.draftState)!(event, { cwd: other })).toEqual({ text: '', images: [] });
  sends.get(IPC_SEND.draftSave)!(sendEvent, { cwd: other, draft: { text: 'replaced', images: [] } });
  expect(readComposerDraft(other).text).toBe('foreign draft');
  expect(prepared).toEqual([]);
  sends.get(IPC_SEND.draftSave)!(sendEvent, { cwd: own, draft: { text: 'own draft', images: [] } });
  expect(readComposerDraft(own).text).toBe('own draft');
  expect(prepared).toEqual([own]);
});

test('draft preparation ignores empty saves, unchanged drafts and repeated teardown flushes', async () => {
  const prepared: string[] = [];
  registerDraftsHandlers((cwd) => { prepared.push(cwd); });
  const save = (draft: ComposerDraft): void => { sends.get(IPC_SEND.draftSave)!(sendEvent, { cwd: own, draft }); };
  save({ text: '', images: [] });
  save({ text: '', images: [], skills: [], artifacts: [] });
  expect(prepared).toEqual([]);
  writeComposerDraft(own, { text: 'Restored draft', images: [] });
  save({ text: 'Restored draft', images: [], skills: [], artifacts: [] });
  expect(prepared).toEqual([]);
  save({ text: 'Changed draft', images: [] });
  expect(prepared).toEqual([own]);
  const flushing = spyOn(tab, 'send').mockImplementation((channel, payload) => {
    expect(channel).toBe(IPC_EMIT.draftFlushRequested);
    save({ text: 'Changed draft', images: [] });
    sends.get(IPC_SEND.draftFlushed)!(sendEvent, payload);
  });
  try {
    for (let flush = 0; flush < 3; flush += 1) await flushComposerDrafts(tab);
    expect(flushing).toHaveBeenCalledTimes(3);
  } finally { flushing.mockRestore(); }
  expect(prepared).toEqual([own]);
  save({ text: '', images: [] });
  save({ text: '', images: [] });
  expect(readComposerDraft(own)).toEqual({ text: '', images: [] });
  expect(prepared).toEqual([own]);
});

test.each([
  ['text', { text: 'Change the layout', images: [] }],
  ['image', { text: '', images: [{ id: 'draft-image', mediaType: 'image/png' }] }],
  ['file', { text: '', images: [{ kind: 'file', id: 'draft-file', mediaType: 'text/plain', name: 'notes.txt', originalSize: 12 }] }],
  ['skill', { text: '', images: [], skills: [{ kind: 'skill', name: 'design', description: 'Review the layout', agent: 'claude' }] }],
  ['artifact', { text: '', images: [], artifacts: [{ kind: 'artifact', artifactId: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', title: 'Layout', pagePath: 'pages/index.html' }] }],
] satisfies [string, ComposerDraft][])('a changed own %s draft prepares only after saving', (_kind, draft) => {
  const prepared: string[] = [];
  registerDraftsHandlers((cwd) => {
    expect(readComposerDraft(cwd)).toEqual(draft);
    prepared.push(cwd);
  });
  sends.get(IPC_SEND.draftSave)!(sendEvent, { cwd: other, draft });
  expect(prepared).toEqual([]);
  sends.get(IPC_SEND.draftSave)!(sendEvent, { cwd: own, draft });
  expect(prepared).toEqual([own]);
  sends.get(IPC_SEND.draftSave)!(sendEvent, { cwd: own, draft: structuredClone(draft) });
  expect(prepared).toEqual([own]);
});

test.each([
  ['image', { text: 'Keep the text', images: [{ id: 'first-image', mediaType: 'image/png' }] }, { text: 'Keep the text', images: [{ id: 'second-image', mediaType: 'image/png' }] }],
  ['skill', { text: 'Keep the text', images: [], skills: [{ kind: 'skill', name: 'design', description: 'Review the layout', agent: 'claude' }] }, { text: 'Keep the text', images: [], skills: [{ kind: 'skill', name: 'review', description: 'Review the page', agent: 'claude' }] }],
  ['artifact', { text: 'Keep the text', images: [], artifacts: [{ kind: 'artifact', artifactId: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', title: 'Layout', pagePath: 'pages/index.html' }] }, { text: 'Keep the text', images: [], artifacts: [{ kind: 'artifact', artifactId: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', title: 'Layout', pagePath: 'pages/details.html' }] }],
] satisfies [string, ComposerDraft, ComposerDraft][])('changing only a draft %s reference prepares the owning Project', (_kind, previous, draft) => {
  writeComposerDraft(own, previous);
  const prepared: string[] = [];
  registerDraftsHandlers((cwd) => { prepared.push(cwd); });
  sends.get(IPC_SEND.draftSave)!(sendEvent, { cwd: own, draft });
  expect(prepared).toEqual([own]);
  expect(readComposerDraft(own)).toEqual(draft);
  sends.get(IPC_SEND.draftSave)!(sendEvent, { cwd: own, draft: structuredClone(draft) });
  expect(prepared).toEqual([own]);
});

test('a draft write ignored after Project removal cannot prepare a process', () => {
  const prepared: string[] = [];
  registerDraftsHandlers((cwd) => { prepared.push(cwd); });
  forgetComposerDraft(own);
  sends.get(IPC_SEND.draftSave)!(sendEvent, { cwd: own, draft: { text: 'A late edit', images: [] } });
  expect(readComposerDraft(own)).toEqual({ text: '', images: [] });
  expect(prepared).toEqual([]);
});

test('publication Canvas camera writes require the asking Tab document', () => {
  registerCanvasHandlers();
  const ownDoc = canvasDocIdFor(own);
  const foreignDoc = canvasDocIdFor(other);
  const camera = { x: 12, y: 34, zoom: 1 };
  sends.get(IPC_SEND.canvasViewport)!(sendEvent, { docId: foreignDoc, pageId: 'page-1', camera });
  expect(readCanvasPageCameras(foreignDoc)).toEqual({});
  sends.get(IPC_SEND.canvasViewport)!(sendEvent, { docId: ownDoc, pageId: 'page-1', camera });
  expect(readCanvasPageCameras(ownDoc)['page-1']).toEqual(camera);
});

test('canvas share only accepts commands from the current request, project and account', async () => {
  registerCanvasHandlers();
  const snapshot = spyOn(canvasHost, 'snapshotOf').mockResolvedValue({ doc: {
    schemaVersion: 1, docId: 'fixture-doc', revision: 1, pages: {}, nodes: {
      frame: { id: 'frame', name: 'Example', pageId: 'page', kind: 'browser', x: 0, y: 0, width: 500, height: 400, order: 0, content: { homeUrl: 'http://localhost:9999/' } },
    },
  } });
  const invoke = invokes.get(IPC_INVOKE.canvasShare)!;
  const command = invokes.get(IPC_INVOKE.canvasShareCommand)!;
  let state: ShareSnapshot = { phase: 'not-shared' };
  const calls: string[] = [];
  const signals: AbortSignal[] = [];
  let resolveOpening!: () => void;
  const opening = new Promise<void>(resolve => { resolveOpening = resolve; });
  let epoch = 1;
  setCanvasSharing(() => ({ epoch, async share(_target, signal) {
    signals.push(signal);
    await opening;
    return {
      snapshot: () => state,
      subscribe: () => () => {},
      command: async value => { calls.push(value); },
    };
  } }));
  try {
    const first = invoke(event, { nodeId: 'frame', requestId: 'old' });
    await Promise.resolve();
    await command(event, { requestId: 'old', command: 'close' });
    resolveOpening();
    expect(await first).toBeNull();
    expect(signals[0]?.aborted).toBe(true);
    expect(await invoke(event, { nodeId: 'frame', requestId: 'current' })).toMatchObject({ snapshot: { phase: 'not-shared' } });
    expect(await command(event, { requestId: 'old', command: 'share' })).toBe(false);
    expect(await command(event, { requestId: 'current', command: 'update' })).toBe(false);
    expect(await command(event, { requestId: 'current', command: 'share' })).toBe(true);
    state = { phase: 'shared', url: 'https://example.test/s/example', publishedRevision: 'fixture' };
    views.register(tab.id, other, { send: () => {} });
    expect(await command(event, { requestId: 'current', command: 'stop' })).toBe(false);
    views.register(tab.id, own, { send: () => {} });
    epoch += 1;
    canvasSharingChanged();
    expect(signals[1]?.aborted).toBe(true);
    expect(await command(event, { requestId: 'current', command: 'stop' })).toBe(false);
    expect(calls).toEqual(['share']);
  } finally {
    canvasSharingChanged();
    setCanvasSharing(() => undefined);
    snapshot.mockRestore();
  }
});

for (const cancelled of [false, true]) test(`canvas share learns its own sign-in epoch only before cancellation: ${cancelled ? 'cancelled' : 'continued'}`, async () => {
  registerCanvasHandlers();
  const snapshot = spyOn(canvasHost, 'snapshotOf').mockResolvedValue({ doc: {
    schemaVersion: 1, docId: 'fixture-doc', revision: 1, pages: {}, nodes: {
      frame: { id: 'frame', name: 'Example', pageId: 'page', kind: 'browser', x: 0, y: 0, width: 500, height: 400, order: 0, content: { homeUrl: 'http://localhost:9999/' } },
    },
  } });
  const invoked = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  let signedIn = false;
  let accepted: boolean | undefined;
  const share = async (_target: unknown, signal: AbortSignal, source: import('../cloud/share-contract.js').CanvasShareSource) => ({
    snapshot: (): ShareSnapshot => ({ phase: 'not-shared' }), subscribe: () => () => {},
    command: async () => { accepted = await source.signIn?.(signal); },
  });
  setCanvasSharing(admit => signedIn ? { epoch: 2, share } : admit ? { epoch: 1, share, async signIn() {
    invoked.resolve();
    await finished.promise;
    signedIn = true;
    canvasSharingChanged();
    return { ok: true };
  } } : undefined);
  try {
    const command = invokes.get(IPC_INVOKE.canvasShareCommand)!;
    await invokes.get(IPC_INVOKE.canvasShare)!(event, { nodeId: 'frame', requestId: 'share' });
    const publish = command(event, { requestId: 'share', command: 'share' });
    const auth = invokes.get(IPC_INVOKE.canvasShareSignIn)!(event, { requestId: 'share', method: 'github' });
    await invoked.promise;
    if (cancelled) expect(await command(event, { requestId: 'share', command: 'cancel' })).toBe(true);
    finished.resolve();
    expect(await auth).toMatchObject({ ok: !cancelled });
    expect(await publish).toBe(!cancelled);
    expect(accepted).toBe(!cancelled);
  } finally {
    canvasSharingChanged();
    setCanvasSharing(() => undefined);
    snapshot.mockRestore();
  }
});

test('publication Frame evidence cannot claim another Tab guest', () => {
  const fromId = spyOn(webContents, 'fromId').mockImplementation((id) => ({
    id, isDestroyed: () => false, getType: () => 'webview', hostWebContents: id === 901 ? tab : {},
  }) as Electron.WebContents);
  try {
    installFrameMirror();
    const docId = canvasDocIdFor(own);
    const facts = { id: 'frame', currentUrl: 'http://localhost:3000', health: 'live', title: 'Fixture' };
    sends.get(IPC_SEND.canvasFrames)!(sendEvent, { docId, frames: [{ ...facts, webContentsId: 902 }] });
    expect(frameMirror().peek(docId, 'frame')?.webContentsId).toBeUndefined();
    sends.get(IPC_SEND.canvasFrames)!(sendEvent, { docId, frames: [{ ...facts, webContentsId: 901 }] });
    expect(frameMirror().peek(docId, 'frame')?.webContentsId).toBe(901);
  } finally { fromId.mockRestore(); }
});
