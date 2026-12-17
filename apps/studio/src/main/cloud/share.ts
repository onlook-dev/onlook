import type { OnlookClient } from './client.js';

type Share = { epoch: number; share: NonNullable<OnlookClient['shareCanvasItem']> };
let current: (() => Share | undefined) | undefined;
const changes = new Set<() => void>();

export function onCanvasSharingChanged(listener: () => void): void {
  changes.add(listener);
}

export function canvasSharingChanged(): void {
  for (const listener of changes) listener();
}

export function setCanvasSharing(read: () => Share | undefined): void {
  current = read;
}

export function canvasSharing(): Share | undefined {
  return current?.();
}
