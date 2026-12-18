import type { ShareCommand, ShareFinding, ShareSnapshot } from '@studio/events';

export interface CanvasShareTarget {
  projectId: string;
  docId: string;
  nodeId: string;
  kind: 'frame' | 'sample';
}

export type ShareCapture =
  | { ok: true; title: string; html: string; revision: string; findings: readonly ShareFinding[]; previewJpeg?: Uint8Array }
  | { ok: false; reason: 'stale' | 'unavailable' };

export interface CanvasShareSource {
  signIn?(signal: AbortSignal): Promise<boolean>;
  revision(): Promise<string | undefined>;
  capture(signal: AbortSignal): Promise<ShareCapture>;
}

export interface CanvasShareSession {
  snapshot(): ShareSnapshot;
  subscribe(listener: () => void): () => void;
  command(command: ShareCommand): Promise<void>;
}

export type ShareCanvasItem = (target: CanvasShareTarget, signal: AbortSignal, source: CanvasShareSource) => Promise<CanvasShareSession>;
