import { describe, expect, it } from 'bun:test';
import type { ServerEntryState } from '@studio/events';
import { newlyLiveServerPorts } from './useCanvasServerBook.js';

function entry(entryId: string, ports: Array<{ port: number; measured: 'live' | 'unverified'; previewUrl?: string }>): ServerEntryState {
  return { entryId, ports } as ServerEntryState;
}

describe('canvas server-book bridge decisions', () => {
  it('reports only ports that transitioned into live', () => {
    const before = [entry('a', [{ port: 3000, measured: 'unverified' }, { port: 3001, measured: 'live' }])];
    const after = [entry('a', [{ port: 3000, measured: 'live' }, { port: 3001, measured: 'live' }])];
    expect(newlyLiveServerPorts(before, after)).toEqual([3000]);
  });

  it('refreshes when a live port receives a new configured preview URL', () => {
    const before = [entry('a', [{ port: 3000, measured: 'live', previewUrl: 'https://my-app.localhost/old' }])];
    const after = [entry('a', [{ port: 3000, measured: 'live', previewUrl: 'https://my-app.localhost/new' }])];
    expect(newlyLiveServerPorts(before, after)).toEqual([3000]);
    expect(newlyLiveServerPorts(after, after)).toEqual([]);
  });

  it('treats a newly observed live entry as a transition', () => {
    expect(newlyLiveServerPorts([], [entry('b', [{ port: 4400, measured: 'live' }])])).toEqual([4400]);
  });
});
