import { handle, on } from '../ipc/bridge.js';
import { onArtifactContentChanged } from '../artifacts/changes.js';
import { IPC_INVOKE, IPC_SEND } from '@studio/events';
import { setProjectThumbnailProvider } from '../workspace/store.js';
import { readCanvasPageCameras, writeCanvasCamera } from './camera.js';
import { installFrameMirror } from './mirror.js';
import { primeThumbnailIndex } from './thumbnail/store.js';
import { projectThumbnailUrl, setCanvasSnapshotProvider } from './thumbnail/index.js';
import { host, snapshotOf, canvasPagedSnapshotFor, setCanvasCurrentPage } from './host.js';
import { createCanvasShare } from './share.js';
import { canvasSharing } from '../cloud/share.js';
import { senderProject } from '../ipc/project-scope.js';
import { frameBindings } from '../frames/bindings.js';
import { framesSession } from '../frames/partition.js';
import { captureBoundFramePage } from './cdp.js';
import { t } from '@studio/i18n';

const prepareShare = createCanvasShare({ available: canvasSharing, snapshot: snapshotOf });

export function registerCanvasHandlers(): void {
  installFrameMirror();
  onArtifactContentChanged((artifactId) => host.artifactChanged(artifactId));
  setCanvasSnapshotProvider(canvasPagedSnapshotFor);
  setProjectThumbnailProvider(projectThumbnailUrl);
  // One sweep at init: a write-only index answers absent for every project a returning user has (ONL-2471).
  primeThumbnailIndex();
  // The door has matched each request's `docId` to the sending view's own document.
  handle(IPC_INVOKE.canvasSnapshot, (project) => snapshotOf(project.root), () => ({ doc: null }));
  handle(IPC_INVOKE.canvasCapturePage, async (project, request, { sender }) => {
    const nodeId = request?.nodeId;
    if (typeof nodeId !== 'string' || !nodeId || nodeId.length > 128) return null;
    const doc = (await snapshotOf(project.root)).doc;
    const node = doc?.nodes[nodeId];
    if (!doc || node?.kind !== 'browser' || sender.isDestroyed() || senderProject(sender.id)?.root !== project.root) return null;
    const guest = frameBindings.guest(sender, doc.docId, node) as Electron.WebContents | undefined;
    if (!guest || guest.isDestroyed() || guest.session !== framesSession() || guest.hostWebContents !== sender) return null;
    const url = guest.getURL();
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const navigates = (_event: Electron.Event, _url: string, _sameDocument: boolean, isMainFrame: boolean) => { if (isMainFrame) cancel(); };
    const current = async () => {
      const latest = (await snapshotOf(project.root)).doc;
      const live = latest?.nodes[nodeId];
      return !controller.signal.aborted && !sender.isDestroyed() && !guest.isDestroyed() && !guest.isLoading() &&
        senderProject(sender.id)?.root === project.root && guest.getURL() === url && latest?.docId === doc.docId &&
        live?.kind === 'browser' && frameBindings.guest(sender, doc.docId, live) === guest;
    };
    sender.once('destroyed', cancel);
    guest.once('destroyed', cancel);
    guest.on('did-start-navigation', navigates);
    try {
      return await captureBoundFramePage(guest, current, t('canvas.capture.staticPage'), controller.signal);
    } catch {
      return null;
    } finally {
      sender.removeListener('destroyed', cancel);
      guest.removeListener('destroyed', cancel);
      guest.removeListener('did-start-navigation', navigates);
    }
  }, () => null);
  handle(IPC_INVOKE.canvasShare, async (project, request, { sender }) => {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const ownsProject = () => !sender.isDestroyed() && senderProject(sender.id)?.root === project.root;
    sender.once('destroyed', cancel);
    try {
      const run = await prepareShare(project.root, request?.nodeId, controller.signal, ownsProject);
      return await run?.() ?? false;
    } finally {
      sender.removeListener('destroyed', cancel);
    }
  }, () => false);
  handle(IPC_INVOKE.canvasPageCameras, (_project, request) => ({ byPage: readCanvasPageCameras(request.docId) }), () => ({ byPage: {} }));
  on(IPC_SEND.canvasOp, (_project, request) => {
    void host.handleOpRequest(request);
  });
  on(IPC_SEND.canvasUndo, (_project, request) => {
    void host.undo(request.docId);
  });
  on(IPC_SEND.canvasRedo, (_project, request) => {
    void host.redo(request.docId);
  });
  on(IPC_SEND.canvasViewport, (_project, save) => {
    if (typeof save.pageId === 'string') writeCanvasCamera(save.docId, save.pageId, save.camera);
  });
  on(IPC_SEND.canvasCurrentPage, (_project, save) => {
    if (typeof save.pageId === 'string') void setCanvasCurrentPage(save.docId, save.pageId);
  });
}
