import { takeComplaints } from '../testing/dom.js';
import { afterEach, beforeEach, expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ReactFlowProvider, useStoreApi } from '@xyflow/react';
import type { CanvasDoc } from '@studio/events';
import { resetCanvasStoreForTests, useCanvasStore } from './store.js';
import { SectionNode } from './SectionNode.js';

const WIDE = 'wide';
const TILE = 'tile';

const doc: CanvasDoc = {
  schemaVersion: 1, docId: 'sections', revision: 0,
  pages: { page: { id: 'page', name: 'Explorations', order: 0 } },
  nodes: {
    [WIDE]: { id: WIDE, kind: 'section', pageId: 'page', name: 'Checkout', x: 0, y: 0, width: 900, height: 800, order: 0, content: {} },
    [TILE]: { id: TILE, kind: 'section', pageId: 'page', name: 'Order summary', x: 0, y: 900, width: 60, height: 40, order: 1, content: {} },
  },
};

let container: HTMLElement;
let root: Root | null = null;
let flowStore: ReturnType<typeof useStoreApi> | null = null;

function Surface({ id }: { id: string }): React.JSX.Element {
  flowStore = useStoreApi();
  return <SectionNode
    id={id} type="section" data={{ name: doc.nodes[id]!.name }}
    selected={false} dragging={false} zIndex={9} isConnectable={false}
    positionAbsoluteX={0} positionAbsoluteY={0} draggable selectable deletable
  />;
}

async function mount(id: string, zoom = 1): Promise<HTMLElement> {
  if (root) { const held = root; root = null; await act(async () => { held.unmount(); }); }
  useCanvasStore.getState().replaceDoc(doc);
  root = createRoot(container);
  await act(async () => { root!.render(<ReactFlowProvider><Surface id={id} /></ReactFlowProvider>); });
  await act(async () => { flowStore!.setState({ transform: [0, 0, zoom] }); });
  return container.querySelector<HTMLElement>('[data-testid="canvas-section"]')!;
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = null;
  flowStore = null;
  container.remove();
  resetCanvasStoreForTests();
  expect(takeComplaints()).toEqual([]);
});

it('draws no ground of its own, so nothing in the node can cover a design', async () => {
  const node = await mount(WIDE);
  expect(node.querySelector('[data-testid="canvas-section-surface"]')).toBeNull();
});

it('keeps the name on a readable line once the Section is smaller than it on screen', async () => {
  expect((await mount(WIDE)).querySelector<HTMLElement>('.canvas-section-title')!.style.width).toBe('900px');
  expect((await mount(WIDE, 0.08)).querySelector<HTMLElement>('.canvas-section-title')!.style.width).toBe('120px');
});

it('takes a press on the name alone, never on the empty band beside it', async () => {
  const node = await mount(WIDE);
  const band = node.querySelector<HTMLElement>('.canvas-section-title')!;
  expect(band.style.pointerEvents).toBe('none');
  expect(band.querySelector<HTMLElement>('[data-testid="canvas-section-name"]')!.style.pointerEvents).toBe('auto');
});

it('keeps the rename field pressable inside the band that takes no press', async () => {
  const node = await mount(WIDE);
  await act(async () => { node.querySelector<HTMLElement>('[data-testid="canvas-section-name"]')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
  const band = node.querySelector<HTMLElement>('.canvas-section-title')!;
  expect(band.style.pointerEvents).toBe('none');
  expect(band.querySelector<HTMLElement>('.nodrag.nopan')!.style.pointerEvents).toBe('auto');
});

it('backs the name once its line reaches past the Section, and leaves it bare while it does not', async () => {
  const name = async (zoom: number) => (await mount(WIDE, zoom)).querySelector<HTMLElement>('[data-testid="canvas-section-name"]')!;
  expect((await name(1)).style.background).toBe('transparent');
  const backed = await name(0.08);
  expect(backed.style.background).toBe('var(--color-background-gray)');
  expect(backed.style.boxShadow).toContain('var(--color-background-gray)');
});
