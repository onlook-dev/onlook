import { expect, it } from 'bun:test';
import type { ServerBookState, ServerEntryState, ServerPortMeasurement } from '@studio/events';
import { previewRecovery } from './preview-recovery.js';

const url = 'http://localhost:3000/';
const empty: ServerBookState = { entries: [], pending: false };
function server(measured: ServerPortMeasurement, entry: Partial<ServerEntryState> = {}): ServerEntryState {
  return { entryId: 'app', folderName: 'app', ownership: 'agent-started', status: 'stopped', everMeasuredLive: true,
    ports: [{ port: 3000, origin: url, preview: { kind: 'port', port: 3000 }, measured, everLive: true }], ...entry };
}

it('projects running, stopped and unknown Preview recovery from the matching server measurement', () => {
  const intent = { press: 'start' as const, entryIds: ['app'] };
  expect(previewRecovery(url, { ...empty, entries: [server('live')] }, true)).toEqual({ actions: 'reload' });
  expect(previewRecovery(url, { ...empty, entries: [server('dead')] }, true)).toEqual({ actions: 'start', intent });
  expect(previewRecovery(url, { ...empty, entries: [server('unverified')] }, true)).toEqual({ actions: 'both', intent });
  expect(previewRecovery(url, empty, true)).toEqual({ actions: 'both', intent: { press: 'start' } });
});

it('does not start a foreign, external or unavailable app, or replace a start in flight', () => {
  expect(previewRecovery(url, empty, false)).toEqual({ actions: 'reload' });
  expect(previewRecovery('https://example.com/', empty, true)).toEqual({ actions: 'reload' });
  expect(previewRecovery(url, { ...empty, pending: true }, true)).toEqual({ actions: 'reload' });
  expect(previewRecovery(url, { ...empty, starterSpawning: true }, true)).toEqual({ actions: 'reload' });
  for (const entry of [server('stranger'), server('dead', { ownership: 'users-own' }), server('dead', { status: 'starting' }), server('dead', { status: 'stopping' })]) {
    expect(previewRecovery(url, { ...empty, entries: [entry] }, true)).toEqual({ actions: 'reload' });
  }
});
