import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, jest, mock } from 'bun:test';
import type { WebContentsView } from 'electron';
import { IPC_SEND } from '@studio/events';
import { revealsOnPaint } from './reveal.js';
import { fromMainFrame, seatedTabs } from './test-support.js';
import { frameFor } from './view-frame.js';

afterEach(() => jest.useRealTimers());

function selection(held: boolean, shownId: string | undefined) {
  jest.useFakeTimers();
  const contents = Object.assign(new EventEmitter(), {
    id: 3536, ipc: new EventEmitter(), isDestroyed: () => false,
    capturePage: mock(() => new Promise(() => {})),
  });
  const view = { webContents: contents, setVisible: mock() };
  const selected = { id: 'selected', isWorking: false, view };
  const previous = { id: 'previous', isWorking: false, view: { webContents: { id: 3537, isDestroyed: () => false }, setVisible: mock() } };
  const host = seatedTabs({
    window: Object.assign(new EventEmitter(), { isDestroyed: () => false, isFocused: () => false }),
    tabs: new Map([[selected.id, selected], [previous.id, previous]]),
    activeId: selected.id, visibleId: shownId, attach: mock(), pushSlots: mock(), broadcastTabs: mock(),
  });
  if (held) {
    host.pieces.presentation.holdBack(selected);
    host.pieces.presentation.revealWhenPainted(selected, view);
    contents.ipc.emit(IPC_SEND.uiReady, fromMainFrame(contents));
  } else frameFor(view as unknown as WebContentsView).dispatch('drawn');
  return { host, selected, previous, contents };
}

describe('a parked view waits for its own rails (ONL-2318)', () => {
  it('holds back a view built for this press', () => {
    expect(revealsOnPaint({ ready: false, isParked: true })).toBe(true);
  });

  it('reveals a spare that has already reported at once', () => {
    expect(revealsOnPaint({ ready: true, isParked: true })).toBe(false);
  });

  it('reveals home at once: it has no rails to wait for', () => {
    expect(revealsOnPaint({ ready: false, isParked: false })).toBe(false);
    expect(revealsOnPaint({ ready: true, isParked: false })).toBe(false);
  });
});

describe('a spare promoted before its own paint', () => {
  it('is held back exactly like a view built at the press', () => {
    expect(revealsOnPaint({ ready: false, isParked: true })).toBe(true);
    expect(revealsOnPaint({ ready: false, isParked: true })).toBe(revealsOnPaint({ ready: false, isParked: true }));
  });
});

describe('the step from the strip selection to what is on screen (ONL-3121)', () => {
  it('waits while nothing is selected, or the selection has no view yet', () => {
    const { host, previous } = selection(false, 'previous');
    for (const selectedId of [undefined, 'missing', 'cold']) {
      host.tabs.set('cold', { id: 'cold', isWorking: false });
      host.activeId = selectedId;
      host.present();
      expect(host.visibleId).toBe(previous.id);
      expect(previous.view.setVisible).not.toHaveBeenCalledWith(false);
    }
    host.window.emit('closed');
  });

  it('settles only when the strip and the screen name the same tab', () => {
    for (const held of [false, true]) {
      const { host, selected, contents } = selection(held, 'selected');
      const captures = contents.capturePage.mock.calls.length;
      host.present();
      expect(host.visibleId).toBe(selected.id);
      expect(contents.capturePage).toHaveBeenCalledTimes(captures);
      expect(selected.view.setVisible).not.toHaveBeenCalledWith(false);
      expect(host.tabs.get(selected.id)?.health).toBeUndefined();
      host.window.emit('closed');
    }
  });

  it('asks a held-back selection for its frame again, and reveals one that already painted', () => {
    for (const shownId of [undefined, 'previous']) {
      for (const held of [false, true]) {
        const { host, selected, contents } = selection(held, shownId);
        host.present();
        expect(host.visibleId).toBe(held ? shownId : selected.id);
        if (held) expect(contents.capturePage.mock.calls.length).toBeGreaterThan(1);
        expect(host.tabs.get(selected.id)?.health).toBeUndefined();
        host.window.emit('closed');
      }
    }
  });

  it('never settles while the strip and the screen disagree', () => {
    for (const hasView of [false, true]) {
      for (const held of [false, true]) {
        for (const shownId of [undefined, 'previous']) {
          const { host, selected } = selection(held, shownId);
          if (!hasView) host.tabs.set(selected.id, { id: selected.id, isWorking: false });
          host.present();
          expect(host.visibleId).toBe(hasView && !held ? selected.id : shownId);
          expect(host.tabs.get(selected.id)?.health).toBeUndefined();
          host.window.emit('closed');
        }
      }
    }
  });
});
