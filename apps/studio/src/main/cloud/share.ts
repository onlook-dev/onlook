import type { OnlookClient } from './client.js';

type Share = { epoch: number; share: NonNullable<OnlookClient['shareCanvasItem']> };
let current: (() => Share | undefined) | undefined;

export function setCanvasSharing(read: () => Share | undefined): void {
  current = read;
}

export function canvasSharing(): Share | undefined {
  return current?.();
}
