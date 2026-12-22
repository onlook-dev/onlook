import { expect, it, mock } from 'bun:test';
import { clipboard } from 'electron';
import { IPC_INVOKE, type CanvasDoc, type CanvasShareView, type ShareCommand, type ShareCopyAnswer, type ShareSnapshot } from '@studio/events';
import type { CanvasShareTarget } from '../cloud/share-contract.js';

const SENDER = 7;
const ROOT = '/project';
const LIVE: ShareSnapshot = { phase: 'shared', url: 'https://example.test/s/example', publishedRevision: 'revision' };

const doc: CanvasDoc = {
  schemaVersion: 1, docId: 'doc', revision: 1, pages: {}, nodes: {
    sample: { id: 'sample', pageId: 'page', kind: 'sample', name: 'Sample', x: 0, y: 0, width: 640, height: 400, order: 0, content: { sampleId: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', title: 'Sample' } },
  },
};

const handlers = new Map<string, (project: unknown, request: unknown, event: unknown) => unknown>();
const written: string[] = [];
const captured: unknown[] = [];
const targets: CanvasShareTarget[] = [];
let owned: string | undefined = ROOT;

mock.module('../ipc/bridge.js', () => ({
  handle: (channel: string, handler: (project: unknown, request: unknown, event: unknown) => unknown) => { handlers.set(channel, handler); },
  on: () => {},
}));
let signedIn = true;
mock.module('../ipc/project-scope.js', () => ({ senderProject: () => owned === undefined ? undefined : { key: 'k', root: owned, canvasDocument: undefined } }));
mock.module('../telemetry/index.js', () => ({ capture: (event: string, properties: unknown) => { captured.push({ event, properties }); } }));
mock.module('./host.js', () => ({ snapshotOf: async () => ({ doc }) }));
mock.module('./share-source.js', () => ({ canvasShareSource: () => ({ revision: async () => undefined, capture: async () => ({ ok: false, reason: 'unavailable' }) }) }));
mock.module('../cloud/share.js', () => ({
  onCanvasSharingChanged: () => {},
  canvasSharing: (admitSignedOut?: boolean) => (signedIn || admitSignedOut === true ? { epoch: 1, share: async (target: CanvasShareTarget) => {
    targets.push(target);
    const listeners = new Set<() => void>();
    return {
      snapshot: () => LIVE,
      subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
      command: async (command: ShareCommand) => { commands.push(command); },
    };
  } } : undefined),
}));

const commands: ShareCommand[] = [];
Object.assign(clipboard, { writeText: (text: string) => { written.push(text); } });
const { registerCanvasShareCopyHandler, registerCanvasShareHandlers } = await import('./share-ipc.js');

function fakeSender() {
  const emitted: CanvasShareView[] = [];
  return {
    emitted,
    sender: { id: SENDER, isDestroyed: () => false, send: (_channel: string, view: CanvasShareView) => { emitted.push(view); }, once: () => {}, removeListener: () => {} },
  };
}

it('answers a Copy link gesture without disturbing the Share panel run already open for the node', async () => {
  handlers.clear();
  registerCanvasShareHandlers();
  registerCanvasShareCopyHandler();
  const project = { key: 'k', root: ROOT, canvasDocument: undefined };
  const { emitted, sender } = fakeSender();
  const open = handlers.get(IPC_INVOKE.canvasShare);
  const copy = handlers.get(IPC_INVOKE.canvasShareCopy);
  const command = handlers.get(IPC_INVOKE.canvasShareCommand);
  if (open === undefined || copy === undefined || command === undefined) throw new Error('the canvas share channels were not registered');

  const view = await open(project, { nodeId: 'sample', requestId: 'req-1' }, { sender }) as CanvasShareView | null;
  expect(view?.snapshot.phase).toBe('shared');

  expect(await copy(project, { nodeId: 'sample' }, { sender })).toEqual({ outcome: 'copied', published: false });
  expect(written).toEqual([LIVE.url]);
  expect(captured).toEqual([{ event: 'canvas_share_copy_result', properties: { outcome: 'copied', published: false } }]);

  expect(await command(project, { requestId: 'req-1', command: 'copy' }, { sender })).toBe(true);
  expect(await command(project, { requestId: 'req-1', command: 'stop' }, { sender })).toBe(true);
  expect(commands).toEqual(['stop']);
  expect(emitted.filter(state => state.retired === true)).toEqual([]);
  expect(targets).toHaveLength(2);
});

it('refuses a gesture from a view whose Project is not the node’s', async () => {
  handlers.clear();
  registerCanvasShareCopyHandler();
  const copy = handlers.get(IPC_INVOKE.canvasShareCopy);
  if (copy === undefined) throw new Error('the Copy link channel was not registered');
  const { sender } = fakeSender();
  owned = '/elsewhere';
  try {
    expect(await copy({ key: 'k', root: ROOT, canvasDocument: undefined }, { nodeId: 'sample' }, { sender }) as ShareCopyAnswer).toEqual({ outcome: 'refused' });
  } finally {
    owned = ROOT;
  }
});

it('answers the signed-out reason without opening a session, and admits the signed-out read', async () => {
  handlers.clear();
  registerCanvasShareCopyHandler();
  const copy = handlers.get(IPC_INVOKE.canvasShareCopy);
  if (copy === undefined) throw new Error('the Copy link channel was not registered');
  const { sender } = fakeSender();
  const opened = targets.length;
  signedIn = false;
  try {
    expect(await copy({ key: 'k', root: ROOT, canvasDocument: undefined }, { nodeId: 'sample' }, { sender }) as ShareCopyAnswer).toEqual({ outcome: 'signed-out' });
    expect(targets).toHaveLength(opened);
  } finally {
    signedIn = true;
  }
});
