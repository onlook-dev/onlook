// A real React Flow pane on a real root: whether button 1 pans is the claim, and only the library's own
// d3-zoom filter can answer it — the store flag is a report, not the gesture (ONL-1864).

import { afterEach, describe, expect, it } from 'bun:test';
import { takeComplaints } from '../testing/dom.js';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ReactFlow, type Viewport } from '@xyflow/react';
import { useCanvasStore } from './store.js';
import { useMiddlePanHold } from './useMiddlePanHold.js';

let root: Root | undefined;
let container: HTMLElement | undefined;
const moves: Viewport[] = [];

/** The canvas's own pan wiring for a tool that is not the hand: button 1, and nothing else. */
function Pane({ panOnDrag }: { panOnDrag: boolean | number[] }): ReactNode {
  useMiddlePanHold();
  return (
    <ReactFlow
      nodes={[]}
      edges={[]}
      panOnDrag={panOnDrag}
      panOnScroll={false}
      zoomActivationKeyCode={null}
      onError={() => undefined}
      onViewportChange={(viewport) => {
        moves.push(viewport);
      }}
    />
  );
}

async function pane(panOnDrag: boolean | number[]): Promise<HTMLElement> {
  moves.length = 0;
  container = document.createElement('div');
  document.body.appendChild(container);
  const created = createRoot(container);
  root = created;
  await act(async () => {
    created.render(<Pane panOnDrag={panOnDrag} />);
  });
  const renderer = container.querySelector('.react-flow__renderer');
  expect(renderer).not.toBeNull();
  return renderer as HTMLElement;
}

function press(type: 'mousedown' | 'mousemove' | 'mouseup', button: number, clientX: number, clientY: number): MouseEvent {
  // `view` is not optional for d3-zoom: it binds the move and release listeners to `event.view`.
  return new MouseEvent(type, { bubbles: true, cancelable: true, button, clientX, clientY, view: window });
}

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = undefined;
  container?.remove();
  container = undefined;
  useCanvasStore.getState().setMiddlePanning(false);
  const complaints = takeComplaints();
  if (complaints.length > 0) throw new Error(`React complained during this test: ${complaints.join(' / ')}`);
});

describe('the middle button as the hand (ONL-1864)', () => {
  it('pans on button 1 in a tool that is not the hand, and reports the hold', async () => {
    const renderer = await pane([1]);

    await act(async () => {
      renderer.dispatchEvent(press('mousedown', 1, 200, 200));
    });
    expect(useCanvasStore.getState().isMiddlePanning).toBe(true);

    await act(async () => {
      window.dispatchEvent(press('mousemove', 1, 260, 240));
    });
    await act(async () => {
      window.dispatchEvent(press('mouseup', 1, 260, 240));
    });

    expect(moves.length).toBeGreaterThan(0);
    expect(moves.at(-1)?.x).toBeGreaterThan(0);
    expect(moves.at(-1)?.y).toBeGreaterThan(0);
    // The gesture, not the release, is what the hand follows.
    expect(useCanvasStore.getState().isMiddlePanning).toBe(false);
  });

  it('leaves button 0 to the selection, so a marquee still boxes', async () => {
    const renderer = await pane([1]);

    await act(async () => {
      renderer.dispatchEvent(press('mousedown', 0, 200, 200));
      window.dispatchEvent(press('mousemove', 0, 260, 240));
      window.dispatchEvent(press('mouseup', 0, 260, 240));
    });

    expect(moves).toHaveLength(0);
    expect(useCanvasStore.getState().isMiddlePanning).toBe(false);
  });

  it('does not report a hold for a middle press outside the canvas', async () => {
    await pane([1]);
    const panel = document.createElement('div');
    document.body.appendChild(panel);

    await act(async () => {
      panel.dispatchEvent(press('mousedown', 1, 10, 10));
    });

    expect(useCanvasStore.getState().isMiddlePanning).toBe(false);
    panel.remove();
  });
});
