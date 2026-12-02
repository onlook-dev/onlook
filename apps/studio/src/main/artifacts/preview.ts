import { artifactPageUrl, type ArtifactPreviewRequest } from '@studio/events';
import { withOffscreenContents } from './offscreen.js';
export { artifactPreviewPreferences } from './offscreen.js';
import { artifactStore } from './instance.js';
import type { ArtifactStore } from './adapter.js';
import { artifactRenderQueue } from './render-queue.js';
import { ImageCaptureError } from '../canvas/image-export.js';
import { PAGE_SETTLED_SCRIPT } from '../canvas/page-settled.js';

export const ARTIFACT_PREVIEW_SIZE = { width: 1000, height: 625 };

export async function withArtifactRenderDeadline<Result>(render: Promise<Result>, timeoutMs: number): Promise<Result> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      render,
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new ImageCaptureError('timeout')), timeoutMs); }),
    ]);
  } finally { clearTimeout(timer); }
}

export async function artifactPreviewPageAvailable(store: Pick<ArtifactStore, 'readPage'>, request: ArtifactPreviewRequest): Promise<boolean> {
  return await store.readPage(request.artifactId, request.pagePath) !== null;
}

export async function withArtifactPageContents<Result>(request: ArtifactPreviewRequest, render: (contents: Electron.WebContents) => Promise<Result>, timeoutMs = 8_000, scale: 1 | 2 = 1): Promise<Result> {
  if (!await artifactPreviewPageAvailable(artifactStore(), request)) throw new Error('preview page unavailable');
  const url = new URL(artifactPageUrl(request.artifactId, request.pagePath)).href;
  return withOffscreenContents(`artifact-${String(scale)}x`, ARTIFACT_PREVIEW_SIZE, url, timeoutMs, async (contents, active) => {
    await contents.loadURL(url);
    if (!active()) throw new Error('preview expired');
    await contents.executeJavaScript(PAGE_SETTLED_SCRIPT);
    if (!active()) throw new Error('preview expired');
    const result = await render(contents);
    if (!active() || contents.getURL() !== url) throw new Error('preview navigation changed');
    return result;
  });
}

export function captureArtifactPreview(request: ArtifactPreviewRequest, wanted: () => boolean = () => true): Promise<string> {
  return artifactRenderQueue.run(wanted, () => withArtifactPageContents(request, async (contents) => {
    const image = await contents.capturePage(undefined, { stayHidden: true, stayAwake: true });
    if (image.isEmpty()) throw new Error('empty preview');
    return image.resize(ARTIFACT_PREVIEW_SIZE).toDataURL();
  }));
}
