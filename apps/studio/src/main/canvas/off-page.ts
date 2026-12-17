import { BrowserWindow } from 'electron';
import { ARTIFACT_SCHEME, artifactPageUrl, type CanvasNode } from '@studio/events';
import { artifactStore } from '../artifacts/instance.js';
import { artifactsSession } from '../artifacts/session.js';
import { manifestPagePath } from '../artifacts/manifest.js';
import { frameCaptureAllows, registerFrameCapture } from '../frames/capture.js';
import { framesSession } from '../frames/partition.js';
import { markAuxiliaryWindow } from '../window/host.js';
import { frameRefusal, type FrameCapture } from './frame-failure.js';
import { PAGE_SETTLED_SCRIPT } from './page-settled.js';
import { createOffPageCaptures, OffPageCaptureFailure, offPageCaptureDimensions } from './off-page-capture.js';

const captures = createOffPageCaptures();

type CaptureWindowOpener = (options: Electron.BrowserWindowConstructorOptions) => Electron.BrowserWindow;

export function captureOffPageFrame(node: CanvasNode, worktreePath: string, signal: AbortSignal, openWindow: CaptureWindowOpener = options => new BrowserWindow(options)): Promise<FrameCapture> {
  const size = offPageCaptureDimensions(node);
  const isFrame = node.kind === 'browser' || node.kind === 'artifact';
  if (!size || !isFrame) return Promise.resolve(frameRefusal(isFrame ? 'onlook_failed' : 'not_found', 'The Frame’s saved dimensions are too large or unavailable for a fresh screenshot.'));
  let url = '';
  if (node.kind === 'browser') {
    try {
      const target = new URL(node.content.homeUrl);
      if (target.protocol !== 'http:' && target.protocol !== 'https:') return Promise.resolve(frameRefusal('frame_not_loaded', 'Fresh screenshots require a saved HTTP or HTTPS URL.'));
      url = target.href;
    } catch { return Promise.resolve(frameRefusal('frame_not_loaded', 'The Frame’s saved URL is invalid.')); }
  }
  return captures.run(worktreePath, signal, (id) => {
    const window = openWindow({
      ...size,
      useContentSize: true,
      show: false,
      focusable: false,
      webPreferences: {
        session: node.kind === 'artifact' ? artifactsSession() : framesSession(),
        offscreen: { deviceScaleFactor: 1 },
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        webviewTag: false,
        // Chromium shows a page's dialog in its own window, which would put this one on screen (ONL-3400).
        disableDialogs: true,
        webSecurity: true,
        focusOnNavigation: false,
        backgroundThrottling: false,
      },
    });
    // Beside Studio's own windows, never in front of them: a hidden window must not parent a dialog or answer a window command (ONL-3400).
    markAuxiliaryWindow(window);
    const contents = window.webContents;
    const release = node.kind === 'browser' ? registerFrameCapture(contents, { id, worktreePath, signal }) : () => {};
    const allowed = (destination: string): boolean => node.kind === 'artifact' ? destination === url : frameCaptureAllows(contents, destination);
    return {
      load: async () => {
        const pin = (): void => { if (!contents.isDestroyed()) contents.setZoomFactor(1); };
        pin();
        contents.on('did-navigate', pin);
        contents.on('zoom-changed', pin);
        contents.setWindowOpenHandler(() => ({ action: 'deny' }));
        contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
        contents.on('will-navigate', (event, destination) => { if (!allowed(destination)) event.preventDefault(); });
        const blocked = (destination: string, isMainFrame: boolean): boolean => isMainFrame ? !allowed(destination) : node.kind === 'artifact' && !destination.startsWith(`${ARTIFACT_SCHEME}://`);
        contents.on('will-redirect', (event, destination, _inPlace, isMainFrame) => { if (blocked(destination, isMainFrame)) event.preventDefault(); });
        contents.on('will-frame-navigate', event => { if (blocked(event.url, event.isMainFrame)) event.preventDefault(); });
        if (node.kind === 'artifact') {
          const manifest = await artifactStore().readManifest(node.content.artifactId);
          const pagePath = manifest === undefined ? undefined : manifestPagePath(manifest, node.content.pagePath);
          if (!pagePath) throw new OffPageCaptureFailure('frame_not_loaded', 'The Artifact’s saved page is unavailable, so there was nothing to screenshot.');
          if (signal.aborted || contents.isDestroyed()) throw new OffPageCaptureFailure('frame_not_loaded', 'The fresh screenshot stopped before the Artifact’s page loaded.');
          url = new URL(artifactPageUrl(node.content.artifactId, pagePath)).href;
        }
        if (!allowed(url)) throw new OffPageCaptureFailure('frame_not_loaded', 'Onlook would not load the Frame’s saved URL for a fresh screenshot: another project holds that port, or the address is not HTTP or HTTPS.');
        await contents.loadURL(url);
      },
      paint: async () => {
        await contents.capturePage({ x: 0, y: 0, width: 1, height: 1 }, { stayHidden: true, stayAwake: true });
        await contents.executeJavaScriptInIsolatedWorld(999, [{ code: PAGE_SETTLED_SCRIPT }]);
      },
      capture: async () => {
        const image = await contents.capturePage(undefined, { stayHidden: true, stayAwake: true });
        const actual = image.getSize();
        if (image.isEmpty()) throw new OffPageCaptureFailure('onlook_failed', 'The fresh page rendered nothing to screenshot.');
        if (actual.width !== size.width || actual.height !== size.height) throw new OffPageCaptureFailure('onlook_failed', `The fresh page rendered at ${String(actual.width)}×${String(actual.height)} instead of the Frame’s saved ${String(size.width)}×${String(size.height)}.`);
        if (!allowed(contents.getURL())) throw new OffPageCaptureFailure('frame_not_loaded', 'The fresh page navigated somewhere Onlook will not screenshot — another project holds that port, or it is not HTTP or HTTPS — so the image was discarded.');
        return image.toPNG().toString('base64');
      },
      dispose: () => {
        release();
        if (!window.isDestroyed()) window.destroy();
      },
    };
  });
}

