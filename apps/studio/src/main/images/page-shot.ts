import type { NativeImage, WebContents } from 'electron';
import { withDeadline } from '../../lib/with-deadline.js';
import { wholeFrameClip } from '../canvas/clip.js';
import { CARD_THUMBNAIL_SLOT } from '../canvas/thumbnail/bounds.js';

const PAINTED = 'new Promise(resolve => { if (document.readyState === "loading") { resolve(false); return; } requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))); })';

/** The chip hover card's well at 2x: a differently shaped image letterboxes onto muted ground there (ONL-2994). */
export const PAGE_SHOT_SIZE = {
  width: CARD_THUMBNAIL_SLOT.width * 2,
  height: CARD_THUMBNAIL_SLOT.height * 2,
} as const;

const SHOT_ASPECT = PAGE_SHOT_SIZE.width / PAGE_SHOT_SIZE.height;

export async function within<Value>(work: Promise<Value>, ms: number): Promise<Value | null> {
  return withDeadline(work, ms, () => null);
}

/** An off-screen capture answers one flat colour rather than failing, and a page covered by one is the bug (ONL-2987). */
export function hasInk(image: NativeImage): boolean {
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
export async function whenPainted(page: WebContents): Promise<boolean> {
  return await within(page.executeJavaScriptInIsolatedWorld(999, [{ code: PAINTED }]), 1500).catch(() => null) === true;
}

/** The crop is taken from the image's own size, so a capture at any density fills the well rather than letterboxing onto it (ONL-2994). */
export function cardShot(image: NativeImage): string {
  const clip = wholeFrameClip(image.getSize(), SHOT_ASPECT);
  return image
    .crop({ x: 0, y: 0, width: Math.round(clip.width), height: Math.round(clip.height) })
    .resize({ width: PAGE_SHOT_SIZE.width, height: PAGE_SHOT_SIZE.height, quality: 'best' })
    .toDataURL();
}

export interface PageShotRecord {
  url: string;
  picture: string;
}

const shots = new Map<string, PageShotRecord>();

/** Read without reaching the surface the picture came from, which may be closed by the time a card asks (ONL-3777). */
export function pageShot(id: string): PageShotRecord | undefined {
  return shots.get(id);
}

type Phase = 'waiting' | 'capturing' | 'judging' | 'kept' | 'idle';

/** A page is loaded before it is painted, so the first capture of a freshly shown view is often still blank. */
const SETTLE_TRIES = 4;
const SETTLE_PAUSE = 300;

const pause = async (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Takes a page's picture only while `composited` answers that page: a hidden view answers one flat colour, or a promise that settles neither way (ONL-2987). */
export class PageShots {
  private run: { id: symbol; phase: Phase } | undefined;

  constructor(private readonly id: string, private readonly composited: () => WebContents | undefined) {}

  take(): void {
    void this.capture(false);
  }

  /** For a moment that recurs: a page whose markup is empty until its app mounts settles before it has painted anything (ONL-3777). */
  takeIfNone(): void {
    void this.capture(true);
  }

  forget(): void {
    if (this.run !== undefined) this.run.phase = 'idle';
    this.run = undefined;
    shots.delete(this.id);
  }

  private async capture(onlyIfNone: boolean): Promise<void> {
    const page = this.composited();
    if (page === undefined || this.run !== undefined) return;
    const url = page.getURL();
    if (onlyIfNone && shots.get(this.id)?.url === url) return;
    const run = { id: Symbol(), phase: 'waiting' as Phase };
    this.run = run;
    const live = (): boolean => this.run?.id === run.id && run.phase !== 'idle' && this.composited() === page && page.getURL() === url;
    try {
      for (let attempt = 0; attempt < SETTLE_TRIES; attempt += 1) {
        if (attempt > 0) {
          await pause(SETTLE_PAUSE);
          if (!live()) return;
          run.phase = 'waiting';
        }
        // One pixel first: a view only starts answering animation frames once a capture has asked it to (ONL-2304).
        if (await within(page.capturePage({ x: 0, y: 0, width: 1, height: 1 }, { stayHidden: true, stayAwake: true }), 1500) === null || !live()) return;
        if (!await whenPainted(page)) { if (!live()) return; continue; }
        if (!live()) return;
        run.phase = 'capturing';
        const image = await within(page.capturePage(undefined, { stayHidden: true, stayAwake: true }), 1500);
        if (image === null || !live()) return;
        run.phase = 'judging';
        if (image.isEmpty() || !hasInk(image)) continue;
        shots.set(this.id, { url, picture: cardShot(image) });
        run.phase = 'kept';
        return;
      }
    } catch {
      return;
    } finally {
      if (run.phase !== 'kept') run.phase = 'idle';
      if (this.run?.id === run.id) this.run = undefined;
    }
  }
}
