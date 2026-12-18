import type { OnlookClient } from './client.js';
import type { OnlookActionResult } from '@studio/events';

type Share = { epoch: number; signIn?: (method: unknown, signal: AbortSignal) => Promise<OnlookActionResult>; share: NonNullable<OnlookClient['shareCanvasItem']> };
let current: ((admitSignedOut: boolean) => Share | undefined) | undefined;
const changes = new Set<() => void>();

export function onCanvasSharingChanged(listener: () => void): void {
  changes.add(listener);
}

export function canvasSharingChanged(): void {
  for (const listener of changes) listener();
}

export function setCanvasSharing(read: (admitSignedOut: boolean) => Share | undefined): void {
  current = read;
}

export function canvasSharing(admitSignedOut = false): Share | undefined {
  return current?.(admitSignedOut);
}
