import { BrowserWindow } from 'electron';
import { createOffscreenOwner } from './offscreen-owner.js';
import { artifactsSession } from './session.js';
import { withArtifactRenderDeadline } from './render-deadline.js';
import { watchArtifactGuest } from '../frames/index.js';
import { markAuxiliaryWindow } from '../window/host.js';
import { ImageCaptureError } from '../canvas/image-export.js';

export function artifactPreviewPreferences(scale: 1 | 2 = 1): Electron.WebPreferences {
  return {
    session: artifactsSession(), sandbox: true, contextIsolation: true, nodeIntegration: false,
    nodeIntegrationInSubFrames: false, webSecurity: true, webviewTag: false,
    disableDialogs: true, backgroundThrottling: false, offscreen: { deviceScaleFactor: scale },
  };
}

export function createOffscreenRenderer(openWindow: (options: Electron.BrowserWindowConstructorOptions) => Electron.BrowserWindow = (options) => new BrowserWindow(options), idleMs = 30_000) {
  const renderer = createOffscreenOwner((key) => {
    const window = openWindow({
      width: 1000, height: 625, useContentSize: true, show: false, focusable: false,
      transparent: true, backgroundColor: '#00000000',
      webPreferences: key === 'text' ? {
        partition: 'studio-preview-text', sandbox: true, contextIsolation: true,
        nodeIntegration: false, nodeIntegrationInSubFrames: false, webviewTag: false, webSecurity: true,
        disableDialogs: true, backgroundThrottling: false, offscreen: { deviceScaleFactor: 1 },
      } : artifactPreviewPreferences(key === 'artifact-2x' ? 2 : 1),
    });
    markAuxiliaryWindow(window);
    if (key !== 'text') watchArtifactGuest(window.webContents);
    else window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    return window;
  }, idleMs);

  return async function withOffscreenContents<Result>(key: string, size: { width: number; height: number }, url: string, timeoutMs: number, render: (contents: Electron.WebContents, active: () => boolean) => Promise<Result>): Promise<Result> {
    const deadline = Date.now() + timeoutMs;
    const lease = renderer.acquire(key);
    const window = lease.resource;
    const contents = window.webContents;
    const active = (): boolean => lease.active() && Date.now() < deadline;
    let healthy = false;
    const navigate = (event: Electron.Event, destination: string): void => { if (destination !== url) event.preventDefault(); };
    const frameNavigate = (event: Electron.Event & { isMainFrame: boolean; url: string }): void => { if (event.isMainFrame && event.url !== url) event.preventDefault(); };
    try {
      contents.on('will-navigate', navigate);
      contents.on('will-redirect', navigate);
      contents.on('will-frame-navigate', frameNavigate);
      window.setContentSize(size.width, size.height);
      const result = await withArtifactRenderDeadline(
        Promise.resolve().then(() => {
          if (!active()) throw new ImageCaptureError('timeout');
          return render(contents, active);
        }).then(async (result) => {
          if (!active()) throw new ImageCaptureError('timeout');
          await contents.loadURL('about:blank');
          if (!active()) throw new ImageCaptureError('timeout');
          return result;
        }), deadline - Date.now());
      if (!active()) throw new ImageCaptureError('timeout');
      healthy = true;
      return result;
    } finally {
      contents.removeListener('will-navigate', navigate);
      contents.removeListener('will-redirect', navigate);
      contents.removeListener('will-frame-navigate', frameNavigate);
      lease.release(healthy);
    }
  };
}

export const withOffscreenContents = createOffscreenRenderer();
