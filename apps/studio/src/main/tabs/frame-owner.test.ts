import { EventEmitter } from 'node:events';
import { describe, expect, it, mock } from 'bun:test';
import type { WebContents } from 'electron';
import { IPC_EMIT, IPC_SEND } from '@studio/events';
import { FrameOwner, frameOwnerFor, observeFrameOwner } from './frame-owner.js';
import { fromMainFrame } from './test-support.js';

describe('the main-frame document owns its paint report', () => {
  for (const phase of ['loading', 'requested', 'ready', 'disposed'] as const) {
    for (const event of ['navigate', 'request', 'loaded', 'dispose'] as const) {
      it(`${event} from ${phase} keeps report ownership total`, () => {
        const owner = new FrameOwner();
        if (phase === 'requested') owner.request();
        if (phase === 'ready') owner.loaded();
        if (phase === 'disposed') owner.dispose();
        const result = owner[event]();
        const ready = phase !== 'disposed' && (event === 'loaded' || (phase === 'ready' && event === 'request'));
        expect(owner.accepts(0)).toBe(ready);
        expect(owner.accepts(1)).toBe(false);
        expect(result).toBe(phase === 'ready' && event === 'request' || phase === 'requested' && event === 'loaded' ? 0 : undefined);
      });
    }
  }

  it('never reissues the outgoing owner when a readiness message arrives after navigation starts', () => {
    const contents = Object.assign(new EventEmitter(), { ipc: new EventEmitter(), isDestroyed: () => false, send: mock() });
    observeFrameOwner(contents as unknown as WebContents);
    observeFrameOwner(contents as unknown as WebContents);
    const owner = frameOwnerFor(contents as unknown as WebContents);
    contents.emit('dom-ready');
    contents.ipc.emit(IPC_SEND.uiReady, fromMainFrame(contents));
    expect(contents.send).toHaveBeenLastCalledWith(IPC_EMIT.tabFrameOwner, 0);
    contents.emit('did-start-navigation', {}, 'about:blank', false, true);
    contents.ipc.emit(IPC_SEND.uiReady, fromMainFrame(contents));
    expect(contents.send).toHaveBeenCalledTimes(1);
    expect(owner.accepts(0)).toBe(false);
    expect(owner.accepts(1)).toBe(false);
    contents.emit('dom-ready');
    expect(contents.send).toHaveBeenLastCalledWith(IPC_EMIT.tabFrameOwner, 1);
    expect(owner.accepts(0)).toBe(false);
    expect(owner.accepts(1)).toBe(true);
    contents.emit('destroyed');
    expect(owner.accepts(1)).toBe(false);
    expect(contents.listenerCount('dom-ready')).toBe(0);
    expect(contents.ipc.listenerCount(IPC_SEND.uiReady)).toBe(0);
  });
});
