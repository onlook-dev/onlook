import { BrowserWindow } from 'electron';
import { createOffscreenOwner } from './offscreen-owner.js';
import { artifactsSession } from './session.js';
import { ImageCaptureError } from '../canvas/image-export.js';
import { watchArtifactGuest } from '../frames/index.js';

export function artifactPreviewPreferences(scale: 1 | 2 = 1): Electron.WebPreferences {
  return {
    session: artifactsSession(), sandbox: true, contextIsolation: true, nodeIntegration: false,
    nodeIntegrationInSubFrames: false, webSecurity: true, webviewTag: false,
    backgroundThrottling: false, offscreen: { deviceScaleFactor: scale },
  };
}

const renderer = createOffscreenOwner((key) => {
  const window = new BrowserWindow({
    width: 1000, height: 625, useContentSize: true, show: false,
    transparent: true, backgroundColor: '#00000000',
    webPreferences: key === 'text' ? {
      partition: 'studio-preview-text', sandbox: true, contextIsolation: true,
      nodeIntegration: false, webviewTag: false, webSecurity: true,
      backgroundThrottling: false, offscreen: { deviceScaleFactor: 1 },
    } : artifactPreviewPreferences(key === 'artifact-2x' ? 2 : 1),
  });
  if (key !== 'text') watchArtifactGuest(window.webContents);
  else window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  return window;
});

export async function withOffscreenContents<Result>(key: string, size: { width: number; height: number }, url: string, timeoutMs: number, render: (contents: Electron.WebContents, active: () => boolean) => Promise<Result>): Promise<Result> {
  const lease = renderer.acquire(key);
  const window = lease.resource;
  const contents = window.webContents;
  let healthy = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const navigate = (event: Electron.Event, destination: string): void => { if (destination !== url) event.preventDefault(); };
  const frameNavigate = (event: Electron.Event & { isMainFrame: boolean; url: string }): void => { if (event.isMainFrame && event.url !== url) event.preventDefault(); };
  contents.on('will-navigate', navigate);
  contents.on('will-redirect', navigate);
  contents.on('will-frame-navigate', frameNavigate);
  try {
    window.setContentSize(size.width, size.height);
    const result = await Promise.race([
      render(contents, lease.active).then(async (result) => {
        if (!lease.active()) throw new Error('offscreen lease expired');
        await contents.loadURL('about:blank');
        return result;
      }),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new ImageCaptureError('timeout')), Math.max(0, timeoutMs)); }),
    ]);
    healthy = lease.active();
    return result;
  } finally {
    clearTimeout(timer);
    contents.removeListener('will-navigate', navigate);
    contents.removeListener('will-redirect', navigate);
    contents.removeListener('will-frame-navigate', frameNavigate);
    lease.release(healthy);
  }
}
