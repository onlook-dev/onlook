import '../testing/dom.js';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { originForPort, type PreviewClaim, type ServerEntryState, type ServerPortState } from '@studio/events';
import { useServerStore } from '../server/store.js';
import { takeComplaints } from '../testing/dom.js';
import { useCanvasStore } from './store.js';
import { newlyLiveServerClaims, useCanvasServerBook } from './useCanvasServerBook.js';

function entry(
  entryId: string,
  ports: Array<Pick<ServerPortState, 'port' | 'measured'> & Partial<ServerPortState>>,
): ServerEntryState {
  return {
    entryId,
    folderName: entryId,
    ownership: 'agent-started',
    status: ports.some((port) => port.measured === 'live') ? 'running' : 'stopped',
    ports: ports.map((port) => ({ origin: originForPort(port.port), preview: { kind: 'port', port: port.port }, everLive: true, ...port })),
    everMeasuredLive: true,
  };
}

describe('canvas server-book bridge decisions', () => {
  it('reports only ports that transitioned into live', () => {
    const before = [entry('a', [{ port: 3000, measured: 'unverified' }, { port: 3001, measured: 'live' }])];
    const after = [entry('a', [{ port: 3000, measured: 'live' }, { port: 3001, measured: 'live' }])];
    expect(newlyLiveServerClaims(before, after)).toEqual([{ kind: 'port', port: 3000 }]);
  });

  it('treats a newly observed live entry as a transition', () => {
    expect(newlyLiveServerClaims([], [entry('b', [{ port: 4400, measured: 'live' }])])).toEqual([{ kind: 'port', port: 4400 }]);
  });
});

describe('mounted canvas server-book subscription', () => {
  let root: Root;
  let container: HTMLDivElement;
  let serverState: ReturnType<typeof useServerStore.getState>;
  let canvasState: ReturnType<typeof useCanvasStore.getState>;
  let followed: PreviewClaim[];

  beforeEach(() => {
    serverState = useServerStore.getState();
    canvasState = useCanvasStore.getState();
    useServerStore.setState({ entries: [], blockedPorts: undefined, blockedPreviewOrigins: undefined, pending: false, starterSpawning: false, stopPressed: false });
    useCanvasStore.setState({ serverEntries: [], blockedServerPorts: undefined, blockedPreviewOrigins: undefined });
    followed = [];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
    useServerStore.setState(serverState, true);
    useCanvasStore.setState(canvasState, true);
    expect(takeComplaints()).toEqual([]);
  });

  function ServerBookSubscriber() {
    useCanvasServerBook((preview) => { followed.push(preview); });
    return null;
  }

  async function mount(): Promise<void> {
    await act(async () => { root.render(createElement(ServerBookSubscriber)); });
  }

  async function publish(entries: ServerEntryState[]): Promise<void> {
    await act(async () => { useServerStore.getState().apply({ entries, pending: false }); });
  }

  it('carries foreign ownership without a local entry and clears an omitted projection', async () => {
    useServerStore.getState().apply({ entries: [], pending: false, blockedPorts: [3000], blockedPreviewOrigins: ['https://preview.example.test'] });
    await mount();
    expect(useCanvasStore.getState().serverEntries).toEqual([]);
    expect(useCanvasStore.getState().blockedServerPorts).toEqual([3000]);
    expect(useCanvasStore.getState().blockedPreviewOrigins).toEqual(['https://preview.example.test']);

    await act(async () => {
      useServerStore.getState().apply({ entries: [], pending: false, blockedPorts: [3000, 4000], blockedPreviewOrigins: ['https://other.localhost'] });
    });
    expect(useCanvasStore.getState().blockedServerPorts).toEqual([3000, 4000]);
    expect(useCanvasStore.getState().blockedPreviewOrigins).toEqual(['https://other.localhost']);

    await publish([]);
    expect(useCanvasStore.getState().blockedServerPorts).toBeUndefined();
    expect(useCanvasStore.getState().blockedPreviewOrigins).toBeUndefined();
    expect(followed).toEqual([]);
  });

  it('forwards only each newly live child port and its own named Preview URL', async () => {
    const webPreviewUrl = 'https://web.localhost:1355/design?mode=dark';
    const apiPreviewUrl = 'https://api.localhost:1355/status?format=json';
    const web = (measured: ServerPortState['measured']) => entry('web', [{ port: 3000, measured, preview: { kind: 'detected', port: 3000, url: webPreviewUrl } }]);
    const api = (measured: ServerPortState['measured']) => entry('api', [{ port: 3001, measured, preview: { kind: 'manual', port: 3001, url: apiPreviewUrl } }]);

    await publish([api('dead'), web('dead')]);
    await mount();
    expect(followed).toEqual([]);

    await publish([api('dead'), web('live')]);
    expect(followed).toEqual([web('live').ports[0]!.preview]);
    expect(useCanvasStore.getState().serverEntries).toEqual([api('dead'), web('live')]);

    await publish([api('dead'), web('live')]);
    expect(followed).toEqual([web('live').ports[0]!.preview]);

    await publish([web('live'), api('live')]);
    expect(followed).toEqual([web('live').ports[0]!.preview, api('live').ports[0]!.preview]);

    await publish([web('live'), api('live')]);
    expect(followed).toEqual([web('live').ports[0]!.preview, api('live').ports[0]!.preview]);
  });

  it.each([undefined, 'https://web.localhost:1355/design?mode=dark'])(
    'applies an initially live server without retrying it (Preview URL: %s)',
    async (previewUrl) => {
      const preview: PreviewClaim = previewUrl === undefined ? { kind: 'port', port: 3000 } : { kind: 'manual', port: 3000, url: previewUrl };
      const live = entry('web', [{ port: 3000, measured: 'live', preview }]);
      await publish([live]);
      await mount();

      expect(useCanvasStore.getState().serverEntries).toEqual([live]);
      expect(followed).toEqual([]);

      await publish([entry('web', [{ port: 3000, measured: 'live', preview }])]);
      expect(followed).toEqual([]);
    },
  );

  it.each(['manual', 'detected'] as const)('follows a live fallback replaced by a live %s claim exactly once', async (kind) => {
    const fallback: PreviewClaim = { kind: 'port', port: 3000 };
    const preview: PreviewClaim = { kind, port: 3000, url: 'https://preview.example.test/design?mode=dark' };
    const web = (measured: ServerPortState['measured'], claim: PreviewClaim) => entry('web', [{ port: 3000, measured, preview: { ...claim } }]);

    await publish([web('dead', fallback)]);
    await mount();
    await publish([web('live', fallback)]);
    expect(followed).toEqual([fallback]);

    await publish([web('live', preview)]);
    expect(followed).toEqual([fallback, preview]);
    expect(useCanvasStore.getState().serverEntries).toEqual([web('live', preview)]);

    await publish([web('live', preview)]);
    await publish([web('live', preview)]);
    expect(followed).toEqual([fallback, preview]);

    const changed: PreviewClaim = { kind, port: 3000, url: 'https://preview.example.test/next?mode=light' };
    await publish([web('live', changed)]);
    await publish([web('live', changed)]);
    expect(followed).toEqual([fallback, preview, changed]);

    await publish([web('dead', changed)]);
    await publish([web('dead', preview)]);
    expect(followed).toEqual([fallback, preview, changed]);
    await publish([web('live', preview)]);
    expect(followed).toEqual([fallback, preview, changed, preview]);
  });

  it('reports the transitioning entry claim without following other entries sharing its child port', async () => {
    const webPreview: PreviewClaim = { kind: 'manual', port: 3000, url: 'https://web.example.test/' };
    const apiPreview: PreviewClaim = { kind: 'detected', port: 3000, url: 'https://api.example.test/' };
    const web = (measured: ServerPortState['measured']) => entry('web', [{ port: 3000, measured, preview: webPreview }]);
    const api = entry('api', [{ port: 3000, measured: 'live', preview: apiPreview }]);
    await publish([api, web('dead')]);
    await mount();

    await publish([api, web('live')]);
    expect(followed).toEqual([webPreview]);
    expect(followed[0]).toBe(webPreview);
    await publish([web('live'), api]);
    expect(followed).toEqual([webPreview]);

    const replacement = entry('replacement', [{ port: 3000, measured: 'live', preview: apiPreview }]);
    await publish([replacement, web('live')]);
    expect(followed).toEqual([webPreview, apiPreview]);
  });

  it('continues forwarding legacy child-port transitions without a Preview URL', async () => {
    await publish([entry('legacy', [{ port: 4400, measured: 'dead' }])]);
    await mount();

    await publish([entry('legacy', [{ port: 4400, measured: 'live' }])]);
    expect(followed).toEqual([{ kind: 'port', port: 4400 }]);

    await publish([entry('legacy', [{ port: 4400, measured: 'live' }])]);
    expect(followed).toEqual([{ kind: 'port', port: 4400 }]);
  });
});
