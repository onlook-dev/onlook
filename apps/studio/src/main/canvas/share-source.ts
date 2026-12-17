import { createHash } from 'node:crypto';
import { t } from '@studio/i18n';
import type { CanvasNode } from '@studio/events';
import type { CanvasShareSource, ShareCapture } from '../cloud/share-contract.js';
import { senderProject } from '../ipc/project-scope.js';
import { frameBindings } from '../frames/bindings.js';
import { artifactStore } from '../artifacts/instance.js';
import { shareArtifact } from '../artifacts/export.js';
import { framesSession } from '../frames/partition.js';
import { knownProject } from '../workspace/store.js';
import { captureBoundFramePage } from './cdp.js';
import { snapshotOf } from './host.js';

const captures = new WeakMap<Electron.WebContents, Promise<void>>();

export async function captureCanvasPage(sender: Electron.WebContents, project: string, docId: string, node: CanvasNode, signal?: AbortSignal) {
  if (node.kind !== 'browser') return null;
  if (sender.isDestroyed() || senderProject(sender.id)?.root !== project) return null;
  const guest = frameBindings.guest(sender, docId, node) as Electron.WebContents | undefined;
  if (!guest || guest.isDestroyed() || guest.session !== framesSession() || guest.hostWebContents !== sender || signal?.aborted) return null;
  const url = guest.getURL();
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const navigates = (_event: Electron.Event, _url: string, _sameDocument: boolean, isMainFrame: boolean) => { if (isMainFrame) cancel(); };
  const current = async () => {
    const latest = (await snapshotOf(project)).doc;
    const live = latest?.nodes[node.id];
    return !controller.signal.aborted && !sender.isDestroyed() && !guest.isDestroyed() && !guest.isLoading() &&
      senderProject(sender.id)?.root === project && guest.getURL() === url && latest?.docId === docId &&
      live?.kind === node.kind && frameBindings.guest(sender, docId, live) === guest;
  };
  sender.once('destroyed', cancel);
  guest.once('destroyed', cancel);
  guest.on('did-start-navigation', navigates);
  signal?.addEventListener('abort', cancel, { once: true });
  const previous = captures.get(guest);
  const next = Promise.withResolvers<void>();
  const queued = previous ? previous.then(() => next.promise) : next.promise;
  captures.set(guest, queued);
  try {
    if (previous) await previous;
    if (!await current()) return null;
    return await captureBoundFramePage(guest, current, t('canvas.capture.staticPage'), controller.signal);
  } catch {
    return null;
  } finally {
    next.resolve();
    if (captures.get(guest) === queued) captures.delete(guest);
    sender.removeListener('destroyed', cancel);
    guest.removeListener('destroyed', cancel);
    guest.removeListener('did-start-navigation', navigates);
    signal?.removeEventListener('abort', cancel);
  }
}

export function canvasShareSource(sender: Electron.WebContents, project: string, docId: string, node: CanvasNode, owner: AbortSignal): CanvasShareSource {
  const capture = async (signal: AbortSignal): Promise<ShareCapture> => {
    const active = AbortSignal.any([signal, owner]);
    if (active.aborted) return { ok: false, reason: 'stale' };
    const doc = (await snapshotOf(project)).doc;
    const latest = doc?.nodes[node.id];
    if (doc?.docId !== docId || latest?.kind !== node.kind || active.aborted) return { ok: false, reason: 'stale' };
    const record = latest.kind === 'sample' ? knownProject(project) : undefined;
    const page = latest.kind === 'sample' ? await shareArtifact(artifactStore(), latest.content.sampleId, latest.content.pagePath, record === undefined || record.internal === 'artifacts' ? [] : [record.sourceRepoName]).then(result => result.ok ? result : null)
      : await captureCanvasPage(sender, project, docId, latest, active);
    const after = (await snapshotOf(project)).doc;
    if (active.aborted || sender.isDestroyed() || senderProject(sender.id)?.root !== project || after?.docId !== docId ||
      JSON.stringify(after.nodes[node.id]?.content) !== JSON.stringify(latest.content)) return { ok: false, reason: 'stale' };
    if (!page) return { ok: false, reason: 'unavailable' };
    const title = 'title' in page ? page.title : t('canvas.capture.staticPage');
    const revision = createHash('sha256').update(JSON.stringify([title, page.html])).digest('hex');
    return { ok: true, title, html: page.html, revision, findings: page.findings };
  };
  return {
    capture,
    async revision() {
      const result = await capture(owner);
      return result.ok ? result.revision : undefined;
    },
  };
}
