import { useEffect } from 'react';
import type { PreviewClaim, ServerEntryState } from '@studio/events';
import { useServerStore } from '../server/store.js';
import { useCanvasStore } from './store.js';

export function newlyLiveServerClaims(
  previous: readonly ServerEntryState[],
  current: readonly ServerEntryState[],
): PreviewClaim[] {
  const previousByEntryId = new Map<string, ServerEntryState>();
  for (const entry of previous) {
    if (!previousByEntryId.has(entry.entryId)) previousByEntryId.set(entry.entryId, entry);
  }
  const live: PreviewClaim[] = [];
  for (const entry of current) {
    const previousByPort = new Map<number, ServerEntryState['ports'][number]>();
    for (const port of previousByEntryId.get(entry.entryId)?.ports ?? []) {
      if (!previousByPort.has(port.port)) {
        previousByPort.set(port.port, port);
      }
    }
    for (const port of entry.ports) {
      const previousPort = previousByPort.get(port.port);
      const previousClaim = previousPort?.preview;
      const claim = port.preview;
      if (port.measured === 'live' && (
        previousPort?.measured !== 'live' ||
        previousClaim === undefined ||
        previousClaim.kind !== claim.kind ||
        previousClaim.port !== claim.port ||
        (claim.kind !== 'port' && previousClaim.kind !== 'port' && previousClaim.url !== claim.url)
      )) {
        live.push(claim);
      }
    }
  }
  return live;
}

export function useCanvasServerBook(followServerPort: (preview: PreviewClaim) => void): void {
  useEffect(() => {
    const applyServerBook = useCanvasStore.getState().applyServerBook;
    const initial = useServerStore.getState();
    applyServerBook(initial.entries, initial.blockedPorts, initial.blockedPreviewOrigins);
    return useServerStore.subscribe((state, previous) => {
      applyServerBook(state.entries, state.blockedPorts, state.blockedPreviewOrigins);
      for (const claim of newlyLiveServerClaims(previous.entries, state.entries)) {
        followServerPort(claim);
      }
    });
  }, [followServerPort]);
}
