export const PREVIEW_TOOLBAR_HEIGHT = 44;
export const PREVIEW_TAB_HEIGHT = 36;

export interface PreviewOpenRequest {
  webContentsId: number;
  name: string;
}

export type PreviewAction =
  | { kind: 'navigate'; url: string }
  | { kind: 'back' | 'forward' | 'reload' | 'detach' | 'attach' | 'close' };

export interface PreviewState {
  id: string;
  revision: number;
  name: string;
  url: string;
  phase: 'loading' | 'ready' | 'failed';
  placement: 'attached' | 'detached';
  canGoBack: boolean;
  canGoForward: boolean;
}

export function previewUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 8192) return undefined;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password ? url.href : undefined;
  } catch {
    return undefined;
  }
}
