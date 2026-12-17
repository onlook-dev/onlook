import { localPort, matchServerPort, type PreviewRecovery, type RunIntent, type ServerBookState } from '@studio/events';

export function previewRecovery(url: string, snapshot: ServerBookState, canStart: boolean): { actions: PreviewRecovery; intent?: RunIntent } {
  if (!canStart || localPort(url) === null || snapshot.pending || snapshot.starterSpawning) return { actions: 'reload' };
  const match = matchServerPort(snapshot.entries, url);
  if (match && (match.entry.ownership === 'users-own' || match.port.measured === 'stranger' || match.port.measured === 'live' || match.entry.status !== 'stopped')) return { actions: 'reload' };
  return {
    actions: match?.port.measured === 'dead' ? 'start' : 'both',
    intent: { press: 'start', ...(match === undefined ? {} : { entryIds: [match.entry.entryId] }) },
  };
}
