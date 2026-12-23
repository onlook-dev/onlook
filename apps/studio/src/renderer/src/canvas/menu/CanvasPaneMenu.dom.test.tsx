import '../../testing/dom.js';
import { expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { CanvasDoc, WindowControlsEdge } from '@studio/events';

import { seedFlags } from '../../flags/store.js';
import { installBridge } from '../../testing/bridge.js';
import { macGlyphsIn } from '../../testing/keyGlyphs.js';
import { useCanvasStore } from '../store.js';
import { CanvasPaneMenu } from './CanvasPaneMenu.js';

const DOC: CanvasDoc = {
  schemaVersion: 1,
  docId: 'canvas-pane-menu',
  revision: 1,
  pages: { pg_main: { id: 'pg_main', name: 'Canvas', order: 0 } },
  nodes: {},
};

const noop = (): void => {};

/** The menu answers a right-click on React Flow's own pane and stops every other one. */
async function hintsWith(controls: WindowControlsEdge): Promise<string> {
  const previous = { bridge: window.studio, doc: useCanvasStore.getState().doc };
  installBridge({ windowControls: controls });
  seedFlags({ sections: true });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    useCanvasStore.setState({ doc: DOC });
    await act(async () => root.render(
      <CanvasPaneMenu fitAll={noop} paste={noop}><div className="react-flow__pane" data-testid="pane" /></CanvasPaneMenu>,
    ));
    const pane = container.querySelector('[data-testid="pane"]');
    if (pane === null) throw new Error('The pane menu rendered no pane');
    await act(async () => {
      pane.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }));
    });
    return [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent ?? '').join(' ');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    seedFlags({});
    window.studio = previous.bridge;
    useCanvasStore.setState({ doc: previous.doc });
  }
}

it('draws the Mac glyphs where the window buttons lead (ONL-3187)', async () => {
  const hints = await hintsWith('leading');
  expect(hints).toContain('⌘V');
  expect(hints).toContain('⇧S');
});

it('names its keys instead of drawing Mac glyphs where the window buttons trail (ONL-3187)', async () => {
  const hints = await hintsWith('trailing');
  expect(macGlyphsIn(hints)).toEqual([]);
  expect(hints).toContain('Ctrl+V');
  expect(hints).toContain('Shift+S');
});
