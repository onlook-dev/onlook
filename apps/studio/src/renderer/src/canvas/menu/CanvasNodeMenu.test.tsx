import { expect, it, spyOn } from 'bun:test';
import * as React from 'react';
import type { ContextMenu } from '@astryxdesign/core/ContextMenu';

import { useCanvasStore } from '../store.js';
import { CanvasNodeMenu } from './CanvasNodeMenu.js';

function menu(isOpen: boolean) {
  const changes: unknown[] = [];
  const spies = [
    spyOn(React, 'useState').mockImplementation(() => [isOpen, (next: unknown) => { changes.push(next); }]),
    spyOn(React, 'useRef').mockImplementation(() => ({ current: null })),
    spyOn(React, 'useEffect').mockImplementation(() => {}),
    spyOn(React, 'useInsertionEffect').mockImplementation(() => {}),
  ];
  try {
    const element = CanvasNodeMenu({ nodeId: 'frame', children: <span data-testid="trigger" /> }) as React.ReactElement<React.ComponentProps<typeof ContextMenu>>;
    return { props: element.props, changes };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

it('mounts node menu contents only while open, including after reopening', () => {
  for (const isOpen of [false, true, false, true]) {
    const { props } = menu(isOpen);
    if (isOpen) {
      expect(React.isValidElement(props.menuContent)).toBe(true);
      expect((props.menuContent as React.ReactElement<{ nodeId: string; isMenuOpen: boolean }>).props).toEqual({
        nodeId: 'frame', isMenuOpen: true,
      });
    } else {
      expect(props.menuContent).toBeNull();
    }
    expect(props.menuWidth).toBe(200);
    expect(React.isValidElement(props.children)).toBe(true);
  }
});

it('claims an unselected node on opening, preserves an existing multi-selection, and never selects on closing', () => {
  const previousIds = useCanvasStore.getState().selectedNodeIds;
  const previousSelect = useCanvasStore.getState().selectFrame;
  const select = spyOn(useCanvasStore.getState(), 'selectFrame').mockImplementation(() => {});
  try {
    useCanvasStore.setState({ selectedNodeIds: ['other'] });
    const opened = menu(false);
    opened.props.onOpenChange?.(true);
    expect(opened.changes).toEqual([true]);
    expect(select).toHaveBeenCalledWith('frame', false);
    select.mockClear();

    useCanvasStore.setState({ selectedNodeIds: ['frame', 'other'] });
    menu(false).props.onOpenChange?.(true);
    expect(select).not.toHaveBeenCalled();
    expect(useCanvasStore.getState().selectedNodeIds).toEqual(['frame', 'other']);

    const closed = menu(true);
    closed.props.onOpenChange?.(false);
    expect(closed.changes).toEqual([false]);
    expect(select).not.toHaveBeenCalled();
  } finally {
    select.mockRestore();
    useCanvasStore.setState({ selectedNodeIds: previousIds, selectFrame: previousSelect });
  }
});
