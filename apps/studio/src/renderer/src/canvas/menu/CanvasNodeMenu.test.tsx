import '../../testing/dom.js';
import { expect, it, mock, spyOn } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import * as toastUi from '@astryxdesign/core/Toast';
import type { CanvasDoc, OnlookState, ShareCopyAnswer, WindowControlsEdge } from '@studio/events';
import { seedCapabilities } from '../../capabilities.js';
import { installBridge } from '../../testing/bridge.js';
import { macGlyphsIn } from '../../testing/keyGlyphs.js';

import { useExportPanel } from '../sample/exportPanelState.js';
import { forgetShareHandoff, peekShareHandoff } from '../sample/shareHandoff.js';
import { useCanvasStore } from '../store.js';
import { CanvasNodeMenu } from './CanvasNodeMenu.js';

const toasted: string[] = [];
mock.module('@astryxdesign/core/Toast', () => ({ ...toastUi, useToast: () => (toast: { body: string }) => { toasted.push(toast.body); } }));

const NODE_ID = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const DOC_ID = 'canvas-node-menu';

const doc = (kind: 'browser' | 'sample' = 'browser'): CanvasDoc => ({
  schemaVersion: 1,
  docId: DOC_ID,
  revision: 1,
  pages: { pg_main: { id: 'pg_main', name: 'Canvas', order: 0 } },
  nodes: {
    [NODE_ID]: kind === 'browser'
      ? {
          id: NODE_ID, pageId: 'pg_main', kind: 'browser', name: 'Frame 01',
          x: 0, y: 0, width: 1280, height: 800, order: 0, content: { homeUrl: 'http://localhost:3000/' },
        }
      : {
          id: NODE_ID, pageId: 'pg_main', kind: 'sample', name: 'Sketch 01',
          x: 0, y: 0, width: 1280, height: 800, order: 0, content: { sampleId: 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb', title: 'Sketch 01' },
        },
  },
});

function openMenu(trigger: Element): void {
  trigger.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }));
}

const items = (): Element[] => [...document.querySelectorAll('[role="menuitem"]')];

const SIGNED_IN: OnlookState = { revision: 1, session: 'signed-in', connection: 'connected', me: null, profile: null, shareEnabled: true };

const labelled = (label: string): boolean => items().some((item) => item.textContent?.trim() === label);

async function sharing(
  run: (trigger: Element, notify: (state: OnlookState) => void) => Promise<void>,
  options: { kind?: 'browser' | 'sample'; copy?: () => Promise<ShareCopyAnswer> } = {},
): Promise<void> {
  let notify: ((state: OnlookState) => void) | undefined;
  const previous = { bridge: window.studio, panel: useExportPanel.getState() };
  installBridge({
    onOnlookState: (listener) => { notify = listener; return () => {}; },
    onlookState: async () => SIGNED_IN,
    telemetryEvent: () => Promise.resolve(),
    ...(options.copy === undefined ? {} : { canvasShareCopy: options.copy }),
  });
  seedCapabilities({ account: true });
  toasted.length = 0;
  forgetShareHandoff();
  try {
    await mounted(async (trigger) => run(trigger, (state) => notify?.(state)), options.kind);
  } finally {
    seedCapabilities();
    window.studio = previous.bridge;
    useExportPanel.setState(previous.panel, true);
    forgetShareHandoff();
  }
}

it('shows Share and Copy link only while the signed-in provider supports it', async () => {
  await sharing(async (trigger, notify) => {
    await act(async () => openMenu(trigger));
    expect([labelled('Share'), labelled('Copy link')]).toEqual([true, true]);
    await act(async () => notify({ revision: 2, session: 'signed-out', connection: 'idle', me: null, profile: null }));
    expect([labelled('Share'), labelled('Copy link')]).toEqual([false, false]);
  });
});

it('offers Copy link for a Sample as well as a Frame', async () => {
  await sharing(async (trigger) => {
    await act(async () => openMenu(trigger));
    expect(labelled('Copy link')).toBe(true);
  }, { kind: 'sample' });
});

it('reports that it is working and then that the link was copied', async () => {
  await sharing(async (trigger) => {
    await act(async () => openMenu(trigger));
    const row = items().find((item) => item.textContent?.trim() === 'Copy link');
    await act(async () => { (row as HTMLElement | undefined)?.click(); });
    expect(toasted).toEqual(['Preparing the link', 'Copied']);
    expect(useExportPanel.getState().isOpen).toBe(false);
  }, { kind: 'sample', copy: async () => ({ outcome: 'copied', published: true }) });
});

it('opens the Share panel carrying the reason when publishing stopped for review', async () => {
  await sharing(async (trigger) => {
    await act(async () => openMenu(trigger));
    const row = items().find((item) => item.textContent?.trim() === 'Copy link');
    await act(async () => { (row as HTMLElement | undefined)?.click(); });
    expect(toasted).toEqual(['Preparing the link', 'Couldn’t copy the link']);
    expect(useExportPanel.getState().isOpen).toBe(true);
    expect(useCanvasStore.getState().selectedNodeIds).toEqual([NODE_ID]);
    expect(peekShareHandoff({ docId: DOC_ID, nodeId: NODE_ID })).toEqual({ phase: 'needs-review', findings: ['machine-path'] });
  }, { kind: 'sample', copy: async () => ({ outcome: 'needs-review', findings: ['machine-path'] }) });
});

it('says the link did not copy when the gesture has no panel to offer', async () => {
  for (const copy of [async () => ({ outcome: 'refused' }) as ShareCopyAnswer, () => Promise.reject(new Error('no bridge'))]) {
    await sharing(async (trigger) => {
      await act(async () => openMenu(trigger));
      const row = items().find((item) => item.textContent?.trim() === 'Copy link');
      await act(async () => { (row as HTMLElement | undefined)?.click(); });
      expect(toasted).toEqual(['Preparing the link', 'Couldn’t copy the link']);
      expect(useExportPanel.getState().isOpen).toBe(false);
    }, { kind: 'sample', copy });
  }
});

async function mounted(run: (trigger: Element) => Promise<void>, kind: 'browser' | 'sample' = 'browser'): Promise<void> {
  const previous = { doc: useCanvasStore.getState().doc, selectedNodeIds: useCanvasStore.getState().selectedNodeIds };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    useCanvasStore.setState({ doc: doc(kind), selectedNodeIds: [NODE_ID] });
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

async function hintsWith(controls: WindowControlsEdge): Promise<string> {
  const previous = window.studio;
  installBridge({ windowControls: controls });
  let hints = '';
  try {
    await mounted(async (trigger) => {
      await act(async () => openMenu(trigger));
      hints = items().map((item) => item.textContent ?? '').join(' ');
    });
  } finally {
    window.studio = previous;
  }
  return hints;
}

it('draws the Mac glyphs where the window buttons lead (ONL-3187)', async () => {
  const hints = await hintsWith('leading');
  expect(hints).toContain('⌘D');
  expect(hints).toContain('⌫');
});

it('names its keys instead of drawing Mac glyphs where the window buttons trail (ONL-3187)', async () => {
  const hints = await hintsWith('trailing');
  expect(macGlyphsIn(hints)).toEqual([]);
  expect(hints).toContain('Ctrl+D');
  expect(hints).toContain('Backspace');
});
