import { clipboard } from 'electron';
import { IPC_EMIT, IPC_INVOKE, shareCommands, shareLink, type CanvasShareView, type ShareLink, type ShareSnapshot } from '@studio/events';
import { handle } from '../ipc/bridge.js';
import { senderProject } from '../ipc/project-scope.js';
import { canvasSharing, onCanvasSharingChanged } from '../cloud/share.js';
import type { CanvasShareSession, CanvasShareSource } from '../cloud/share-contract.js';
import { snapshotOf } from './host.js';
import { canvasShareSource } from './share-source.js';

type Operation = { phase: 'opening' } | { phase: 'ready'; session: CanvasShareSession; source: CanvasShareSource };
type ShareRun = { requestId: string; project: string; epoch: number; close(): void; operation: Operation };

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
    !sender.isDestroyed() && senderProject(sender.id)?.root === run.project && canvasSharing()?.epoch === run.epoch;

  onCanvasSharingChanged(() => {
    for (const run of runs.values()) run.close();
  });

  handle(IPC_INVOKE.canvasShare, async (project, request, { sender }) => {
    const offer = canvasSharing();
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
    const run: ShareRun = { requestId, project: project.root, epoch: offer.epoch, close, operation: { phase: 'opening' } };
    runs.set(senderId, run);
    sender.once('destroyed', close);
    const view = (snapshot: ShareSnapshot): CanvasShareView => ({ nodeId, requestId, snapshot: safeSnapshot(snapshot), outOfDate: false });
    try {
      const doc = (await snapshotOf(project.root)).doc;
      const node = doc?.nodes[nodeId];
      if (!doc || (node?.kind !== 'browser' && node?.kind !== 'sample') || !owns(sender, run)) { close(); return null; }
      const source = canvasShareSource(sender, project.root, doc.docId, node, controller.signal);
      const session = await offer.share({ projectId: doc.docId, docId: doc.docId, nodeId, kind: node.kind === 'browser' ? 'frame' : 'sample' }, controller.signal, source);
      if (!owns(sender, run)) { close(); return null; }
      run.operation = { phase: 'ready', session, source };
      unsubscribe = session.subscribe(() => {
        if (owns(sender, run)) sender.send(IPC_EMIT.canvasShareState, view(session.snapshot()));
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

  handle(IPC_INVOKE.canvasShareCommand, async (_project, request, { sender }) => {
    const run = runs.get(sender.id);
    if (!run || run.requestId !== request?.requestId) return false;
    if (request.command === 'close') { run.close(); return true; }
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
