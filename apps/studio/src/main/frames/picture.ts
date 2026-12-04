import type { NativeImage, Session, WebContents } from 'electron';
import type { FramePictureRequest, FramePictureResult } from '@studio/events';
import { canvasPicture } from '../images/canvas-picture.js';
import { CLIP_TILE, wholeFrameClip } from '../canvas/clip.js';

const PAINTED = 'new Promise(resolve => { if (document.readyState === "loading") { resolve(false); return; } requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))); })';
const kept = new WeakMap<WebContents, { url: string; picture: string; tile: NativeImage }>();
interface PictureRun {
  id: symbol;
  phase: 'waiting-for-paint' | 'capturing' | 'encoding' | 'completed' | 'cancelled';
  result: Promise<string | undefined>;
}
const capturing = new WeakMap<WebContents, PictureRun>();

/** An off-screen capture answers one flat colour rather than failing, and a Frame covered by one is the bug (ONL-2987). */
function hasInk(image: NativeImage): boolean {
  const bytes = image.toBitmap();
  if (bytes.length < 8) return false;
  const ground = bytes.readUInt32LE(0);
  const stride = Math.max(4, Math.floor(bytes.length / 16_384) * 4);
  for (let index = 0; index + 4 <= bytes.length; index += stride) {
    if (bytes.readUInt32LE(index) !== ground) return true;
  }
  return false;
}

/** Two frames: what a page was just told to do reaches its surface only after it paints (ONL-2304). */
async function whenGuestPainted(guest: WebContents): Promise<boolean> {
  return await within(guest.executeJavaScriptInIsolatedWorld(999, [{ code: PAINTED }]), 1500).catch(() => null) === true;
}

function capturableUrl(guest: WebContents, owner?: WebContents): string | null {
  if (guest.isDestroyed() || guest.getType() !== 'webview' || (owner !== undefined && guest.hostWebContents !== owner)) return null;
  const url = guest.getURL();
  return /^https?:\/\//.test(url) ? url : null;
}

async function within<Value>(work: Promise<Value>, ms: number): Promise<Value | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

export async function rememberFramePicture(guest: WebContents): Promise<string | undefined> {
  const url = capturableUrl(guest);
  if (url === null || guest.isLoading() || guest.debugger.isAttached()) return;
  const existing = capturing.get(guest);
  if (existing !== undefined) return existing.result;
  let complete: (picture: string | undefined) => void = () => {};
  const result = new Promise<string | undefined>(resolve => { complete = resolve; });
  const run: PictureRun = { id: Symbol(), phase: 'waiting-for-paint', result };
  capturing.set(guest, run);
  let picture: string | undefined;
  const cancel = (): void => { run.phase = 'cancelled'; };
  const invalidate = (details: { isMainFrame: boolean }): void => { if (details.isMainFrame) cancel(); };
  const current = (): boolean => capturing.get(guest)?.id === run.id && run.phase !== 'cancelled' && !guest.isDestroyed() && guest.getURL() === url;
  guest.on('did-start-navigation', invalidate);
  guest.on('destroyed', cancel);
  try {
    if (!await whenGuestPainted(guest) || !current()) { cancel(); return; }
    run.phase = 'capturing';
    const image = await within(guest.capturePage(undefined, { stayHidden: true, stayAwake: true }), 1500);
    if (image === null || image.isEmpty() || !current()) { cancel(); return; }
    run.phase = 'encoding';
    picture = canvasPicture(image).image;
    if (hasInk(image)) kept.set(guest, { url, picture, tile: cardTile(image) });
    return picture;
  } catch {
    cancel();
    return undefined;
  } finally {
    if (run.phase !== 'cancelled') run.phase = 'completed';
    if (capturing.get(guest)?.id === run.id) capturing.delete(guest);
    guest.removeListener('did-start-navigation', invalidate);
    guest.removeListener('destroyed', cancel);
    complete(run.phase === 'completed' ? picture : undefined);
  }
}

function cardTile(image: NativeImage): NativeImage {
  return image.crop(wholeFrameClip(image.getSize())).resize({ width: CLIP_TILE.width, height: CLIP_TILE.height, quality: 'best' });
}

/** A next-task card's last resort for a frame it could not capture now (ONL-2977). */
export function rememberedFramePicture(guest: WebContents): NativeImage | undefined {
  const remembered = guest.isDestroyed() ? undefined : kept.get(guest);
  return remembered?.url === guest.getURL() ? remembered.tile : undefined;
}

/** The page it was taken from is gone, so it can never be served again; held, it would sit in main until the guest dies (ONL-2987). */
export function forgetFramePicture(guest: WebContents): void {
  kept.delete(guest);
  const run = capturing.get(guest);
  if (run !== undefined) run.phase = 'cancelled';
  capturing.delete(guest);
}

export function createFramePicture(lookup: (id: number) => WebContents | undefined, pausedPicture: (guest: WebContents) => string | undefined, frames: () => Session) {
  return async (sender: WebContents, request: FramePictureRequest): Promise<FramePictureResult> => {
    if (!Number.isSafeInteger(request?.webContentsId) || request.webContentsId <= 0 || (request.afterPaint !== undefined && typeof request.afterPaint !== 'boolean') || (request.retake !== undefined && typeof request.retake !== 'boolean')) return null;
    const guest = lookup(request.webContentsId);
    if (!guest) return null;
    const url = capturableUrl(guest, sender);
    if (url === null || guest.session !== frames()) return null;
    if (request.retake) {
      void rememberFramePicture(guest);
      return null;
    }
    if (!request.afterPaint) {
      const paused = pausedPicture(guest);
      if (paused !== undefined) return paused;
      const remembered = kept.get(guest);
      return remembered?.url === url ? remembered.picture : null;
    }
    let active = true;
    const invalidate = (details: { isMainFrame: boolean }): void => { if (details.isMainFrame) active = false; };
    const current = (): boolean => active && !sender.isDestroyed() && !guest.isDestroyed() && guest.hostWebContents === sender && guest.getURL() === url;
    guest.on('did-start-navigation', invalidate);
    try {
      if (!await whenGuestPainted(guest) || !current()) return null;
      // One pixel: only whether the surface answers at all is read from this (ONL-2304).
      const image = await within(guest.capturePage({ x: 0, y: 0, width: 1, height: 1 }, { stayHidden: true, stayAwake: true }), 1500);
      return image !== null && !image.isEmpty() && current() ? true : null;
    } catch {
      return null;
    } finally {
      active = false;
      guest.removeListener('did-start-navigation', invalidate);
    }
  };
}
