import { parseHttpUrl } from './canvas-url.js';
import type { StartHold } from './start-hold.js';

export const PREVIEW_TOOLBAR_HEIGHT = 44;
export const PREVIEW_TAB_HEIGHT = 36;

export interface PreviewOpenRequest {
  webContentsId: number;
  name: string;
}

export type PreviewAction =
  | { kind: 'navigate'; url: string }
  | { kind: 'back' | 'forward' | 'reload' | 'detach' | 'attach' | 'close' | 'start-app' };

export type PreviewRecovery = 'reload' | 'start' | 'both';

export interface PreviewState {
  id: string;
  revision: number;
  name: string;
  url: string;
  phase: 'loading' | 'ready' | 'failed';
  placement: 'attached' | 'detached';
  canGoBack: boolean;
  canGoForward: boolean;
  recovery?: PreviewRecovery;
  /** Set when main refused this tab's Start: the Project's agent can't start it (ONL-3732). */
  startHold?: StartHold;
}

export function previewUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 8192) return undefined;
  const url = parseHttpUrl(value);
  return url !== undefined && !url.username && !url.password ? url.href : undefined;
}
