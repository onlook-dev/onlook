import type { WebContents, Session } from 'electron';
import { ARTIFACT_SCHEME, type ArtifactSnapshot, type ArtifactSnapshotRequest } from '@studio/events';
import { canvasPicture } from '../images/canvas-picture.js';
import { withDeadline } from '../../lib/with-deadline.js';

export function createArtifactSnapshotter(lookup: (id: number) => WebContents | undefined, session: () => Session) {
  let running: { phase: 'capturing' | 'invalidated' | 'expired' | 'settled' } | undefined;
  return async (sender: WebContents, request: ArtifactSnapshotRequest): Promise<ArtifactSnapshot | null> => {
    if (running !== undefined || !Number.isInteger(request?.webContentsId) || typeof request?.url !== 'string') return null;
    const guest = lookup(request.webContentsId);
    if (!guest) return null;
    const owner = { phase: 'capturing' as 'capturing' | 'invalidated' | 'expired' | 'settled' };
    const current = () => owner.phase === 'capturing' && !guest.isDestroyed() && !sender.isDestroyed() &&
      guest.getType() === 'webview' && guest.hostWebContents === sender && guest.session === session() &&
      guest.getURL() === request.url && request.url.startsWith(`${ARTIFACT_SCHEME}://`) && !guest.isLoading();
    if (!current()) return null;
    running = owner;
    const navigation = () => { if (owner.phase === 'capturing') owner.phase = 'invalidated'; };
    guest.on('did-start-loading', navigation);
    const capture = (async (): Promise<ArtifactSnapshot | null> => {
      try {
        const image = await guest.capturePage(undefined, { stayHidden: true });
        if (!current() || image.isEmpty()) return null;
        return canvasPicture(image);
      } catch {
        return null;
      } finally {
        guest.removeListener('did-start-loading', navigation);
        owner.phase = 'settled';
        if (running === owner) running = undefined;
      }
    })();
    return withDeadline(capture, 1500, () => { owner.phase = 'expired'; return null; });
  };
}
