import { randomUUID } from 'node:crypto';
import { clipboard, net } from 'electron';
import { IPC_EMIT, IPC_INVOKE, type CanvasLinkStatus } from '@studio/events';
import { t } from '@studio/i18n';
import { applyCanvasOps, snapshotOf } from '../canvas/host.js';
import { pathExecutable } from '../env/executable.js';
import { userEnv } from '../env/shell-env.js';
import { flagOn } from '../flags/index.js';
import { handle } from '../ipc/bridge.js';
import { log } from '../log/index.js';
import { broadcastToRenderers } from '../tabs/broadcast.js';
import { capture } from '../telemetry/index.js';
import { startLiveLink } from './live.js';
import { fetchSharedCanvas, sharedCanvasOps } from './shared.js';
import { createLinkSession } from './session.js';
import { openTunnel } from './tunnel.js';

const logger = log('canvas-link');

const session = createLinkSession({
  canvasOf: async (root) => (await snapshotOf(root)).doc,
  publisher: async () => {
    const env = await userEnv();
    const cloudflared = pathExecutable('cloudflared', env);
    if (cloudflared === undefined) return undefined;
    return (doc, signal) => startLiveLink(
      doc,
      {
        title: t('canvas.link.boardTitle'),
        open: t('canvas.link.openFrame'),
        openInOnlook: t('canvas.link.openInOnlook'),
        hint: t('canvas.link.boardHint'),
        fit: t('canvas.link.fit'),
        zoomIn: t('menu.view.zoomIn'),
        zoomOut: t('menu.view.zoomOut'),
      },
      (origin) => openTunnel(cloudflared, origin, { env, signal }),
    );
  },
  addTo: async (root, origin) => {
    // Electron's fetch, so the person's proxy settings apply.
    const shared = await fetchSharedCanvas(origin, net.fetch as typeof fetch);
    if (shared === undefined) return undefined;
    let landed: string | undefined;
    const result = await applyCanvasOps('user', (doc) => {
      const ops = sharedCanvasOps(doc, shared, (name) => t('canvas.link.pageName', { name }), randomUUID);
      landed = ops.find((op) => op.type === 'create-page')?.page.id;
      return ops;
    }, root);
    return result.ok ? landed : undefined;
  },
  record: ({ outcome, frames, origins }) => capture('canvas_link_result', { outcome, frame_count: frames, origin_count: origins }),
  failed: (error) => logger.warn('could not create the link', { error: error instanceof Error ? error.message : 'unknown' }),
  changed: () => broadcastToRenderers(IPC_EMIT.canvasLinkChanged, undefined as void),
});

export const endCanvasLink = session.end;

/** `onlook://canvas`: a browser asked this app to open a shared Canvas. */
export function receiveCanvasLink(link: string): void {
  // Kept even before flags load: with the flag off no control ever asks for it.
  session.offer(link);
}

export function registerCanvasLinkHandlers(): void {
  handle(IPC_INVOKE.canvasLink, async (project, request): Promise<CanvasLinkStatus> => {
    if (!flagOn('canvas-link')) return { phase: 'off' };
    if (typeof request === 'object') return typeof request?.add === 'string' ? session.add(project.root, request.add) : session.status(project.root);
    if (request === 'start') await session.start(project.root);
    else if (request === 'dismiss') session.dismiss();
    else if (request === 'stop') session.end();
    else if (request === 'copy') {
      const url = session.url();
      if (url !== undefined) clipboard.writeText(url);
    }
    return session.status(project.root);
  }, () => ({ phase: 'off' }));
}
