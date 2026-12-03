import { readFileSync } from 'node:fs';
import type { NativeImage } from 'electron';
import interFont from '@fontsource-variable/inter/files/inter-latin-wght-normal.woff2?asset';
import { offscreenRenderQueue } from '../../artifacts/render-queue.js';
import { thumbnailTextAtlas, type ThumbnailTextPlacement } from './text.js';
import { withOffscreenContents } from '../../artifacts/offscreen.js';

let font: string | undefined;

export function renderThumbnailText(placements: readonly ThumbnailTextPlacement[], deadlineMs: number, wanted: () => boolean): Promise<ReadonlyMap<string, NativeImage>> {
  return offscreenRenderQueue.run(() => wanted() && Date.now() < deadlineMs, () => captureText(placements, deadlineMs));
}

function captureText(placements: readonly ThumbnailTextPlacement[], deadlineMs: number): Promise<ReadonlyMap<string, NativeImage>> {
  font ??= readFileSync(interFont).toString('base64');
  const atlas = thumbnailTextAtlas(placements, font);
  if (atlas.slots.size === 0 || Date.now() >= deadlineMs) return Promise.resolve(new Map());
  const url = `data:text/html;charset=utf-8,${encodeURIComponent(atlas.html)}`;
  return withOffscreenContents('text', atlas, url, deadlineMs - Date.now(), async (contents, active) => {
    await contents.loadURL(url);
    if (!active()) throw new Error('text preview expired');
    await contents.executeJavaScript('document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))');
    if (!active()) throw new Error('text preview expired');
    const image = await contents.capturePage(undefined, { stayHidden: true, stayAwake: true });
    if (!active() || image.isEmpty()) throw new Error('empty text preview');
    const size = image.getSize();
    if (size.width !== atlas.width || size.height !== atlas.height) throw new Error('incomplete text preview');
    const images = new Map<string, NativeImage>();
    for (const [id, rect] of atlas.slots) images.set(id, image.crop(rect));
    return images;
  });
}
