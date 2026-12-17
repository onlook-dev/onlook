import { clipboard } from 'electron';
import { IPC_EMIT, IPC_INVOKE, shareCommands, shareLink, type CanvasShareView, type ShareLink, type ShareSnapshot } from '@studio/events';
import { handle } from '../ipc/bridge.js';
import { senderProject } from '../ipc/project-scope.js';
import { canvasSharing, onCanvasSharingChanged } from '../cloud/share.js';
import type { CanvasShareSession, CanvasShareSource } from '../cloud/share-contract.js';
import { snapshotOf } from './host.js';
import { canvasShareSource } from './share-source.js';

type Operation = { phase: 'opening' } | { phase: 'ready'; session: CanvasShareSession; source: CanvasShareSource };
type SignIn = { phase: 'idle' } | { phase: 'waiting' | 'authenticating'; signal: AbortSignal; settle(ok: boolean): void; nextEpoch?: number };
type ShareRun = { requestId: string; project: string; epoch: number; close(): void; retire(): void; operation: Operation; signIn: SignIn };

function safeLink(link: ShareLink | undefined): ShareLink | undefined {
  if (link === undefined) return undefined;
  try {
    const url = new URL(link.url);
    if (url.protocol === 'https:' && !url.username && !url.password) return { url: url.href, publishedRevision: link.publishedRevision };
  } catch { return undefined; }
  return undefined;
}

function safeSnapshot(snapshot: ShareSnapshot): ShareSnapshot {
  switch (snapshot.phase) {
    case 'shared': {
      const link = safeLink(snapshot);
      if (!link) break;
      return { phase: 'shared', ...link, ...(snapshot.issue ? { issue: snapshot.issue } : {}) };
    }
    case 'updating': {
      const live = safeLink(snapshot.live);
      if (!live) break;
      return { phase: snapshot.phase, live };
    }
    case 'needs-review': {
      const live = safeLink(snapshot.live);
      return { phase: snapshot.phase, findings: snapshot.findings.filter(finding =>
        finding === 'machine-path' || finding === 'local-address' || finding === 'credential-like' || finding === 'visible-frame-data'), ...(live ? { live } : {}) };
    }
    case 'failed': return { phase: snapshot.phase, issue: snapshot.issue };
    case 'disabled': return { phase: snapshot.phase, reason: 'disabled-by-onlook' };
    default: return { phase: snapshot.phase };
  }
  return { phase: 'failed', issue: 'publish' };
}

export function registerCanvasShareHandlers(): void {
  const runs = new Map<number, ShareRun>();
  const owns = (sender: Electron.WebContents, run: ShareRun) => runs.get(sender.id) === run &&
    !sender.isDestroyed() && senderProject(sender.id)?.root === run.project &&
    (canvasSharing(true)?.epoch === run.epoch || (run.signIn.phase === 'authenticating' && run.signIn.nextEpoch !== undefined && canvasSharing()?.epoch === run.signIn.nextEpoch));

  onCanvasSharingChanged(() => {
    for (const run of runs.values()) {
      const next = canvasSharing();
      if (run.signIn.phase === 'authenticating' && next !== undefined && run.signIn.nextEpoch === undefined) run.signIn.nextEpoch = next.epoch;
      else run.retire();
    }
  });

  handle(IPC_INVOKE.canvasShare, async (project, request, { sender }) => {
    const offer = canvasSharing(true);
    const { nodeId, requestId } = request ?? {};
    if (!offer || typeof nodeId !== 'string' || !nodeId || nodeId.length > 128 || typeof requestId !== 'string' || !requestId || requestId.length > 80) return null;
    runs.get(sender.id)?.close();
    const controller = new AbortController();
    const senderId = sender.id;
    let unsubscribe: (() => void) | undefined;
    const close = () => {
      if (runs.get(senderId) !== run) return;
      runs.delete(senderId);
      sender.removeListener('destroyed', close);
      unsubscribe?.();
      controller.abort();
    };
    const view = (snapshot: ShareSnapshot): CanvasShareView => ({ nodeId, requestId, snapshot: safeSnapshot(snapshot), outOfDate: false });
    const send = (state: CanvasShareView) => { if (!sender.isDestroyed()) sender.send(IPC_EMIT.canvasShareState, state); };
    const retire = () => { send({ ...view({ phase: 'not-shared' }), retired: true }); close(); };
    const run: ShareRun = { requestId, project: project.root, epoch: offer.epoch, close, retire, operation: { phase: 'opening' }, signIn: { phase: 'idle' } };
    runs.set(senderId, run);
    sender.once('destroyed', close);
    try {
      const doc = (await snapshotOf(project.root)).doc;
      const node = doc?.nodes[nodeId];
      if (!doc || (node?.kind !== 'browser' && node?.kind !== 'sample') || !owns(sender, run)) { close(); return null; }
      const input = canvasShareSource(sender, project.root, doc.docId, node, controller.signal);
      const authorized = () => owns(sender, run) && canvasSharing()?.epoch === run.epoch;
      const source: CanvasShareSource = {
        revision: () => authorized() ? input.revision() : Promise.resolve(undefined),
        capture: signal => authorized() ? input.capture(signal) : Promise.resolve({ ok: false, reason: 'stale' }),
        signIn(signal) {
          if (authorized()) return Promise.resolve(true);
          const active = AbortSignal.any([controller.signal, signal]);
          if (!offer.signIn || !owns(sender, run) || active.aborted || run.signIn.phase !== 'idle') return Promise.resolve(false);
          return new Promise<boolean>(resolve => {
            const cancel = () => settle(false);
            const settle = (ok: boolean) => {
              active.removeEventListener('abort', cancel);
              run.signIn = { phase: 'idle' };
              resolve(ok);
            };
            active.addEventListener('abort', cancel, { once: true });
            run.signIn = { phase: 'waiting', signal: active, settle };
            send(view({ phase: 'signing-in' }));
          });
        },
      };
      const session = await offer.share({ projectId: doc.docId, docId: doc.docId, nodeId, kind: node.kind === 'browser' ? 'frame' : 'sample' }, controller.signal, source);
      if (!owns(sender, run)) { close(); return null; }
      run.operation = { phase: 'ready', session, source };
      unsubscribe = session.subscribe(() => {
        if (owns(sender, run)) send(view(run.signIn.phase === 'idle' ? session.snapshot() : { phase: 'signing-in' }));
        else close();
      });
      const snapshot = session.snapshot();
      return view(snapshot);
    } catch {
      const current = owns(sender, run);
      close();
      return current ? view({ phase: 'failed', issue: 'publish' }) : null;
    }
  }, () => null);

  const refused = () => ({ ok: false, code: 'superseded' } as const);
  handle(IPC_INVOKE.canvasShareSignIn, async (_project, request, { sender }) => {
    const run = runs.get(sender.id);
    const press = run?.signIn;
    const offer = canvasSharing(true);
    if (!run || run.requestId !== request?.requestId || !owns(sender, run) || press?.phase !== 'waiting' || !offer?.signIn) return refused();
    const attempt = { ...press, phase: 'authenticating' } as const satisfies SignIn;
    run.signIn = attempt;
    const result = await offer.signIn(request.method, attempt.signal).catch(refused);
    if (run.signIn !== attempt || attempt.signal.aborted || !owns(sender, run)) return refused();
    const next = canvasSharing();
    if (result.ok && next !== undefined && run.signIn.nextEpoch === next.epoch) {
      run.epoch = next.epoch;
      attempt.settle(true);
      return result;
    }
    attempt.settle(false);
    return result.ok ? refused() : result;
  }, refused);

  handle(IPC_INVOKE.canvasShareCommand, async (_project, request, { sender }) => {
    const run = runs.get(sender.id);
    if (!run || run.requestId !== request?.requestId) return false;
    if (request.command === 'close') { run.close(); return true; }
    if (request.command === 'cancel' && run.signIn.phase !== 'idle') { run.retire(); return true; }
    if (!owns(sender, run) || run.operation.phase !== 'ready') return false;
    const { session, source } = run.operation;
    const state = safeSnapshot(session.snapshot());
    if (request.command === 'copy') {
      const link = shareLink(state);
      if (!link) return false;
      clipboard.writeText(link.url);
      return true;
    }
    if (request.command === 'refresh') {
      if (state.phase !== 'shared') return false;
      const revision = await source.revision();
      const latest = safeSnapshot(session.snapshot());
      return owns(sender, run) && latest.phase === 'shared' && latest.publishedRevision === state.publishedRevision && revision !== undefined && revision !== latest.publishedRevision;
    }
    if (!shareCommands(state.phase).includes(request.command)) return false;
    await session.command(request.command);
    return owns(sender, run);
  }, () => false);
}
