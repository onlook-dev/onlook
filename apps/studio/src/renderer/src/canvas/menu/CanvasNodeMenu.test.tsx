import '../../testing/dom.js';
import { expect, it, spyOn } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { CanvasDoc, OnlookState } from '@studio/events';
import { seedCapabilities } from '../../capabilities.js';
import { installBridge } from '../../testing/bridge.js';

import { useCanvasStore } from '../store.js';
import { CanvasNodeMenu } from './CanvasNodeMenu.js';

const NODE_ID = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';

const doc = (): CanvasDoc => ({
  schemaVersion: 1,
  docId: 'canvas-node-menu',
  revision: 1,
  pages: { pg_main: { id: 'pg_main', name: 'Canvas', order: 0 } },
  nodes: {
    [NODE_ID]: {
      id: NODE_ID, pageId: 'pg_main', kind: 'browser', name: 'Frame 01',
      x: 0, y: 0, width: 1280, height: 800, order: 0, content: { homeUrl: 'http://localhost:3000/' },
    },
  },
});

function openMenu(trigger: Element): void {
  trigger.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }));
}

const items = (): Element[] => [...document.querySelectorAll('[role="menuitem"]')];

it('shows Share only while the signed-in provider supports it', async () => {
  const signedIn: OnlookState = { revision: 1, session: 'signed-in', connection: 'connected', me: null, profile: null, shareEnabled: true };
  let notify: ((state: OnlookState) => void) | undefined;
  const previous = window.studio;
  installBridge({ onOnlookState: (listener) => { notify = listener; return () => {}; }, onlookState: async () => signedIn });
  seedCapabilities({ account: true });
  try {
    await mounted(async (trigger) => {
      await act(async () => openMenu(trigger));
      expect(items().some((item) => item.textContent?.trim() === 'Share')).toBe(true);
      await act(async () => notify?.({ revision: 2, session: 'signed-out', connection: 'idle', me: null, profile: null }));
      expect(items().some((item) => item.textContent?.trim() === 'Share')).toBe(false);
    });
  } finally {
    seedCapabilities();
    window.studio = previous;
  }
});

async function mounted(run: (trigger: Element) => Promise<void>): Promise<void> {
  const previous = { doc: useCanvasStore.getState().doc, selectedNodeIds: useCanvasStore.getState().selectedNodeIds };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    useCanvasStore.setState({ doc: doc(), selectedNodeIds: [NODE_ID] });
    await act(async () => root.render(
      <CanvasNodeMenu nodeId={NODE_ID} readZoom={() => 1}><span data-testid="trigger" /></CanvasNodeMenu>,
    ));
    const trigger = container.querySelector('[data-testid="trigger"]');
    if (trigger === null) throw new Error('The node menu rendered no trigger');
    await run(trigger);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    useCanvasStore.setState(previous);
  }
}

it('holds no menu items until the menu is opened, and drops them again on every close', async () => {
  await mounted(async (trigger) => {
    expect(items()).toHaveLength(0);
    for (const round of [1, 2]) {
      await act(async () => openMenu(trigger));
      expect(items().length, `round ${String(round)} opened`).toBeGreaterThan(0);
      await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
      expect(items(), `round ${String(round)} closed`).toHaveLength(0);
    }
  });
});

it('claims an unselected node on opening, preserves an existing multi-selection, and never selects on closing', async () => {
  const select = spyOn(useCanvasStore.getState(), 'selectFrame').mockImplementation(() => {});
  try {
    await mounted(async (trigger) => {
      useCanvasStore.setState({ selectedNodeIds: ['other'] });
      await act(async () => openMenu(trigger));
      expect(select).toHaveBeenCalledWith(NODE_ID, false);

      select.mockClear();
      await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
      expect(select).not.toHaveBeenCalled();

      useCanvasStore.setState({ selectedNodeIds: [NODE_ID, 'other'] });
      await act(async () => openMenu(trigger));
      expect(select).not.toHaveBeenCalled();
      expect(useCanvasStore.getState().selectedNodeIds).toEqual([NODE_ID, 'other']);
    });
  } finally {
    select.mockRestore();
  }
});
