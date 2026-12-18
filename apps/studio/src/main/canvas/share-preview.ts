import { randomUUID } from 'node:crypto';
import * as electron from 'electron';
import { createOffscreenRenderer } from '../artifacts/offscreen.js';
import { PAGE_SETTLED_SCRIPT } from './page-settled.js';

const size = { width: 1200, height: 630 };
const maxBytes = 1024 * 1024;
const origin = 'https://share-preview.invalid';
const snapshots = new Map<string, string>();
let previewSession: Electron.Session | undefined;

function hasContent(image: Electron.NativeImage): boolean {
  const pixels = image.resize({ width: 64, height: 34 }).toBitmap();
  for (let offset = 4; offset + 3 < pixels.length; offset += 4) {
    if (pixels.readUInt32LE(offset) !== pixels.readUInt32LE(0)) return true;
  }
  return false;
}

function isolatedPreferences(deviceScaleFactor: number): Electron.WebPreferences {
  if (!previewSession) {
    const target = electron.session.fromPartition('studio-share-preview', { cache: false });
    target.protocol.handle('https', request => {
      const html = snapshots.get(request.url);
      return html === undefined ? new Response(null, { status: 404 }) : new Response(html, {
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    });
    target.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, ({ url, resourceType }, callback) => {
      callback({ cancel: !((resourceType === 'mainFrame' && snapshots.has(url)) || url.startsWith('data:') || url.startsWith('about:')) });
    });
    target.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    target.setPermissionCheckHandler(() => false);
    previewSession = target;
  }
  return {
    session: previewSession, sandbox: true, contextIsolation: true, nodeIntegration: false,
    nodeIntegrationInSubFrames: false, webSecurity: true, webviewTag: false,
    disableDialogs: true, backgroundThrottling: false, offscreen: { deviceScaleFactor },
  };
}

function fittedFrame(html: string, { width, height }: { width: number; height: number }): string {
  const scale = Math.min(size.width / width, size.height / height);
  const left = (size.width - width * scale) / 2;
  const top = (size.height - height * scale) / 2;
  const srcdoc = html.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return '<!doctype html><meta charset="utf-8"><style>html{overflow:hidden;background:#171717}body{margin:0}iframe{position:absolute;border:0;transform-origin:top left}</style>' +
    `<iframe sandbox="allow-same-origin" style="width:${width}px;height:${height}px;left:${left}px;top:${top}px;transform:scale(${scale})" srcdoc="${srcdoc}"></iframe>`;
}

const FRAME_SETTLED_SCRIPT = `(() => {
  const frame = document.querySelector('iframe');
  const page = frame.contentDocument;
  if (!page?.body) throw new Error('Frame preview did not load');
  const root = frame.contentWindow.getComputedStyle(page.documentElement).backgroundColor;
  const body = frame.contentWindow.getComputedStyle(page.body).backgroundColor;
  document.body.style.backgroundColor = root === 'rgba(0, 0, 0, 0)' ? body : root;
  document.body.style.minHeight = '100vh';
  return ((document) => ${PAGE_SETTLED_SCRIPT})(page);
})()`;

export async function captureSharePreview(html: string, kind: 'sample' | 'frame', signal: AbortSignal, viewport?: { width: number; height: number }): Promise<Uint8Array | undefined> {
  signal.throwIfAborted();
  const deviceScaleFactor = kind === 'frame' ? 2 : 1;
  if (kind === 'sample') {
    const wrapper = '<iframe title="Artifact page" sandbox="allow-scripts">';
    if (!html.includes(wrapper)) return undefined;
    html = html.replace(wrapper, '<iframe title="Artifact page" sandbox="">');
  } else {
    if (!viewport) return undefined;
    html = fittedFrame(html, viewport);
  }
  const url = `${origin}/${randomUUID()}`;
  const render = createOffscreenRenderer(undefined, 0, () => isolatedPreferences(deviceScaleFactor));
  snapshots.set(url, html);
  try {
    return await render('share', size, url, 3_000, async (contents, active) => {
      await contents.loadURL(url);
      if (!active() || contents.getURL() !== url) return undefined;
      await contents.executeJavaScript(kind === 'frame' ? FRAME_SETTLED_SCRIPT : PAGE_SETTLED_SCRIPT);
      if (!active() || contents.getURL() !== url) return undefined;
      const image = await contents.capturePage(undefined, { stayHidden: true, stayAwake: true });
      if (!active() || contents.getURL() !== url || image.isEmpty() || (kind === 'sample' && !hasContent(image))) return undefined;
      const raster = kind === 'frame' ? electron.nativeImage.createFromBuffer(image.toPNG({ scaleFactor: deviceScaleFactor })) : image;
      const resized = raster.resize(size);
      for (const quality of [90, 75, 55]) {
        const bytes = resized.toJPEG(quality);
        if (bytes.length < 4 || bytes.length > maxBytes || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) continue;
        const decoded = electron.nativeImage.createFromBuffer(bytes).getSize();
        if (decoded.width === size.width && decoded.height === size.height) return Uint8Array.from(bytes);
      }
      return undefined;
    }, signal);
  } finally {
    snapshots.delete(url);
  }
}
