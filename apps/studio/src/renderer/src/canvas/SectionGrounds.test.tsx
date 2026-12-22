import { takeComplaints } from '../testing/dom.js';
import { afterEach, beforeEach, expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ReactFlow, useStoreApi, type Node } from '@xyflow/react';
import { SECTION_NODE_TYPE } from './model.js';
import { SectionGrounds } from './SectionGrounds.jsx';

const NODE_TYPES = { section: () => null, frame: () => null };

const section = (id: string, x: number, zIndex: number, rest: Partial<Node> = {}): Node => ({
  id, type: SECTION_NODE_TYPE, position: { x, y: 40 }, width: 300, height: 200, zIndex, data: {}, ...rest,
});

let container: HTMLElement;
let root: Root | null = null;
let flowStore: ReturnType<typeof useStoreApi> | null = null;

function Surface(): React.JSX.Element {
  flowStore = useStoreApi();
  return <SectionGrounds />;
}

async function mount(nodes: Node[], zoom = 1): Promise<void> {
  root = createRoot(container);
  await act(async () => {
    root!.render(<ReactFlow nodes={nodes} nodeTypes={NODE_TYPES} onNodesChange={() => undefined}><Surface /></ReactFlow>);
  });
  if (zoom !== 1) await act(async () => { flowStore!.setState({ transform: [0, 0, zoom] }); });
}

const groundIds = (): (string | undefined)[] =>
  [...container.querySelectorAll<HTMLElement>('[data-testid="canvas-section-surface"]')].map((ground) => ground.dataset.sectionGround);

const ground = (): HTMLElement => container.querySelector<HTMLElement>('[data-testid="canvas-section-surface"]')!;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = null;
  flowStore = null;
  container.remove();
  expect(takeComplaints()).toEqual([]);
});

it('draws one ground per Section, outer before inner, so an inner Section paints over its holder', async () => {
  await mount([section('inner', 20, 7), section('outer', 0, 3)]);
  expect(groundIds()).toEqual(['outer', 'inner']);
});

it('draws nothing for a hidden Section, and nothing for anything that is not one', async () => {
  await mount([
    section('shown', 0, 1),
    section('elsewhere', 400, 2, { hidden: true }),
    { id: 'design', type: 'frame', position: { x: 0, y: 0 }, width: 100, height: 100, zIndex: 9, data: {} },
  ]);
  expect(groundIds()).toEqual(['shown']);
});

it("places a ground on its Section's own box", async () => {
  await mount([section('only', 120, 1)]);
  expect([ground().style.left, ground().style.top, ground().style.width, ground().style.height])
    .toEqual(['120px', '40px', '300px', '200px']);
});

it('thickens the ring as the camera pulls back, so it holds its weight on screen', async () => {
  await mount([section('only', 0, 1)], 0.5);
  expect(ground().style.boxShadow).toBe('inset 0 0 0 2px var(--color-border)');
});
