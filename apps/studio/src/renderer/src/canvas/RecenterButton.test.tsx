import '../testing/dom.js';
import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import { act, Profiler, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ReactFlowProvider, useStoreApi, type Node } from '@xyflow/react';
import { takeComplaints } from '../testing/dom.js';
import { RecenterButton } from './RecenterButton.js';

let root: Root;
let container: HTMLDivElement;
let flow: ReturnType<typeof useStoreApi>;
let frames: Map<number, FrameRequestCallback>;
let requests: number;
let commits: number;
let restoreFrames: () => void;

function Surface(): React.JSX.Element {
  flow = useStoreApi();
  return <Profiler id="recenter" onRender={() => { commits += 1; }}><RecenterButton /></Profiler>;
}

function paint(): void {
  const callbacks = [...frames.values()];
  frames.clear();
  act(() => { for (const callback of callbacks) callback(16); });
}

beforeEach(async () => {
  frames = new Map();
  requests = 0;
  commits = 0;
  const request = spyOn(globalThis, 'requestAnimationFrame').mockImplementation(callback => {
    frames.set(++requests, callback);
    return requests;
  });
  const cancel = spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(frameId => { frames.delete(frameId); });
  restoreFrames = () => { request.mockRestore(); cancel.mockRestore(); };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<StrictMode><ReactFlowProvider><Surface /></ReactFlowProvider></StrictMode>);
  });
  const nodes: Node[] = [{ id: 'frame', position: { x: 100, y: 100 }, width: 240, height: 160, data: {} }];
  act(() => { flow.setState({ nodes, width: 1000, height: 800, transform: [0, 0, 1] }); });
  // The library asks for one frame the first time it ever draws a button; shown once here, it is not counted below.
  act(() => { flow.setState({ transform: [-500, 0, 1] }); });
  act(() => { flow.setState({ transform: [0, 0, 1] }); });
  paint();
  requests = 0;
  commits = 0;
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  restoreFrames();
  expect(takeComplaints()).toEqual([]);
});

it('does not schedule an animation frame for each pan input or unrelated store update', () => {
  for (let input = 1; input <= 12; input += 1) {
    act(() => { flow.setState({ transform: [-input * 4, 0, 1] }); });
    paint();
  }
  act(() => { flow.setState({ nodesDraggable: false }); });
  expect(requests).toBe(0);
  expect(commits).toBe(0);
  expect(container.querySelector('[data-testid="canvas-recenter"]')).toBeNull();
});

it('shows and hides Recenter in the same update that crosses the visible boundary', () => {
  act(() => { flow.setState({ transform: [-500, 0, 1] }); });
  expect(container.querySelector('[data-testid="canvas-recenter"]')).not.toBeNull();
  act(() => { flow.setState({ transform: [0, 0, 1] }); });
  expect(container.querySelector('[data-testid="canvas-recenter"]')).toBeNull();
  expect(requests).toBe(0);
});

it('updates for node placement and pane size without scheduling another frame', () => {
  act(() => { flow.setState({ nodes: [{ id: 'frame', position: { x: 1200, y: 100 }, width: 240, height: 160, data: {} }] }); });
  expect(container.querySelector('[data-testid="canvas-recenter"]')).not.toBeNull();
  act(() => { flow.setState({ width: 1600 }); });
  expect(container.querySelector('[data-testid="canvas-recenter"]')).toBeNull();
  expect(requests).toBe(0);
});

it('hides for an empty Canvas even when its previous Frames were offscreen', () => {
  act(() => { flow.setState({ transform: [-500, 0, 1] }); });
  expect(container.querySelector('[data-testid="canvas-recenter"]')).not.toBeNull();
  act(() => { flow.setState({ nodes: [] }); });
  expect(container.querySelector('[data-testid="canvas-recenter"]')).toBeNull();
  expect(requests).toBe(0);
});

it('leaves no pending visibility work when unmounted during a pan', async () => {
  act(() => { flow.setState({ transform: [-500, 0, 1] }); });
  await act(async () => { root.unmount(); });
  expect(frames.size).toBe(0);
  act(() => { flow.setState({ transform: [0, 0, 1] }); });
  expect(frames.size).toBe(0);
});
