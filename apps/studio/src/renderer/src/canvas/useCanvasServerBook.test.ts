import '../testing/dom.js';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { originForPort, type PreviewClaim, type ServerEntryState, type ServerPortState } from '@studio/events';
import { useServerStore } from '../server/store.js';
import { takeComplaints } from '../testing/dom.js';
import { useCanvasStore } from './store.js';
import { newlyLiveServerPorts, useCanvasServerBook } from './useCanvasServerBook.js';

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
    expect(newlyLiveServerPorts(before, after)).toEqual([3000]);
  });

  it('treats a newly observed live entry as a transition', () => {
    expect(newlyLiveServerPorts([], [entry('b', [{ port: 4400, measured: 'live' }])])).toEqual([4400]);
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
    useServerStore.setState({ entries: [], pending: false, starterSpawning: false, stopPressed: false });
    useCanvasStore.setState({ serverEntries: [] });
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

  it('continues forwarding legacy child-port transitions without a Preview URL', async () => {
    await publish([entry('legacy', [{ port: 4400, measured: 'dead' }])]);
    await mount();

    await publish([entry('legacy', [{ port: 4400, measured: 'live' }])]);
    expect(followed).toEqual([{ kind: 'port', port: 4400 }]);

    await publish([entry('legacy', [{ port: 4400, measured: 'live' }])]);
    expect(followed).toEqual([{ kind: 'port', port: 4400 }]);
  });
});
