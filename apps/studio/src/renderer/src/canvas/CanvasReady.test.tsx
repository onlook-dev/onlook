import '../testing/dom.js';
import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ReactFlowProvider, useStoreApi, type Node } from '@xyflow/react';
import { installBridge } from '../testing/bridge.js';
import { takeComplaints } from '../testing/dom.js';
import { CanvasReady } from './CanvasReady.js';

let root: Root;
let container: HTMLDivElement;
let flow: ReturnType<typeof useStoreApi>;
let frames: Map<number, FrameRequestCallback>;
let restoreFrames: () => void;
let reports: number;
let isMounted: boolean;
const emptyNodes: Node[] = [];
const unmeasuredNodes: Node[] = [{ id: 'note', position: { x: 0, y: 0 }, data: {} }];
const measuredNodes: Node[] = [{ ...unmeasuredNodes[0]!, measured: { width: 240, height: 160 } }];

beforeEach(() => {
  frames = new Map();
  let nextFrameId = 0;
  const request = spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
    frames.set(++nextFrameId, callback);
    return nextFrameId;
  });
  const cancel = spyOn(globalThis, 'cancelAnimationFrame').mockImplementation((frameId) => { frames.delete(frameId); });
  restoreFrames = () => { request.mockRestore(); cancel.mockRestore(); };
  reports = 0;
  installBridge({ uiInteractive: (phase) => { if (phase === 'ready') reports += 1; } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  isMounted = true;
});

afterEach(async () => {
  if (isMounted) await act(async () => { root.unmount(); });
  container.remove();
  restoreFrames();
  expect(takeComplaints()).toEqual([]);
});

function Surface(props: Parameters<typeof CanvasReady>[0]): React.JSX.Element {
  flow = useStoreApi();
  return <CanvasReady key={props.docId} {...props} />;
}

async function renderCanvas(docId: string | null, nodes: Node[], flowNodes = nodes): Promise<void> {
  await act(async () => {
    root.render(<StrictMode><ReactFlowProvider><Surface docId={docId} nodes={nodes} /></ReactFlowProvider></StrictMode>);
  });
  await act(async () => { flow.getState().setNodes(flowNodes); });
}

function renderFrame(): void {
  const callbacks = [...frames.values()];
  frames.clear();
  act(() => { for (const callback of callbacks) callback(16); });
}

it('does not report before the canvas document loads even with initialized nodes', async () => {
  await renderCanvas(null, measuredNodes);
  expect(frames.size).toBe(0);
  renderFrame();
  expect(reports).toBe(0);
});

it('does not report a loaded document until its current nodes initialize', async () => {
  await renderCanvas('document', unmeasuredNodes);
  expect(frames.size).toBe(0);
  renderFrame();
  expect(reports).toBe(0);
  await renderCanvas('document', measuredNodes);
  expect(reports).toBe(0);
  expect(frames.size).toBe(1);
  renderFrame();
  expect(reports).toBe(1);
});

it('does not mistake the previous initialized React Flow nodes for the current document', async () => {
  await renderCanvas('previous', measuredNodes);
  const staleFrame = [...frames.values()][0]!;
  await renderCanvas('current', unmeasuredNodes, measuredNodes);
  expect(frames.size).toBe(0);
  act(() => { staleFrame(16); });
  expect(reports).toBe(0);
});

it('reports a valid empty document after a rendering opportunity', async () => {
  await renderCanvas('empty-document', emptyNodes);
  expect(reports).toBe(0);
  expect(frames.size).toBe(1);
  renderFrame();
  expect(reports).toBe(1);
});

it('does not report an empty document until React Flow has adopted its empty node array', async () => {
  await renderCanvas('empty-document', emptyNodes, measuredNodes);
  expect(frames.size).toBe(0);
  renderFrame();
  expect(reports).toBe(0);
  await act(async () => { flow.getState().setNodes(emptyNodes); });
  expect(frames.size).toBe(1);
  renderFrame();
  expect(reports).toBe(1);
});

it('reports a loaded initialized node once across unchanged renders and node updates', async () => {
  await renderCanvas('document', measuredNodes);
  await renderCanvas('document', measuredNodes);
  expect(frames.size).toBe(1);
  renderFrame();
  expect(reports).toBe(1);
  await renderCanvas('document', measuredNodes);
  await renderCanvas('document', [{ ...measuredNodes[0]!, selected: true }]);
  renderFrame();
  expect(reports).toBe(1);
});

it('stops reading React Flow readiness state on pan and zoom after reporting until a new document mounts', async () => {
  const panAndZoom = (): string[] => {
    const nextState = { ...flow.getState(), transform: [120, 80, 1.5] as [number, number, number] };
    const reads: string[] = [];
    act(() => {
      flow.setState(new Proxy(nextState, {
        get(target, property, receiver) {
          reads.push(String(property));
          return Reflect.get(target, property, receiver);
        },
      }), true);
    });
    return [...reads];
  };
  const readinessFields = new Set(['nodes', 'nodeLookup', 'nodesInitialized']);
  const readinessReads = (reads: string[]): string[] => reads.filter((property) => readinessFields.has(property));
  await renderCanvas(null, emptyNodes);
  const providerReads = panAndZoom();
  expect(providerReads).toEqual(expect.arrayContaining(['connectOnClick', 'noPanClassName', 'rfId']));
  expect(readinessReads(providerReads)).toEqual([]);
  await renderCanvas('document', unmeasuredNodes);
  const waitingReads = readinessReads(panAndZoom());
  expect(waitingReads).toContain('nodes');
  expect(waitingReads.some((property) => property === 'nodesInitialized' || property === 'nodeLookup')).toBe(true);
  await renderCanvas('document', measuredNodes);
  renderFrame();
  expect(reports).toBe(1);
  expect(readinessReads(panAndZoom())).toEqual([]);
  await renderCanvas('document', [{ ...measuredNodes[0]!, selected: true }]);
  expect(readinessReads(panAndZoom())).toEqual([]);
  expect(frames.size).toBe(0);
  expect(reports).toBe(1);
  await renderCanvas('next-document', measuredNodes);
  const nextDocumentReads = readinessReads(panAndZoom());
  expect(nextDocumentReads).toContain('nodes');
  expect(nextDocumentReads.some((property) => property === 'nodesInitialized' || property === 'nodeLookup')).toBe(true);
  renderFrame();
  expect(readinessReads(panAndZoom())).toEqual([]);
  expect(reports).toBe(2);
});

it('uses React Flow initialization rules for hidden unmeasured nodes', async () => {
  await renderCanvas('document', [...measuredNodes, { id: 'hidden', position: { x: 0, y: 0 }, data: {}, hidden: true }]);
  expect(frames.size).toBe(1);
  renderFrame();
  expect(reports).toBe(1);
});

it('cancels a stale document frame and only publishes the replacement document', async () => {
  await renderCanvas('previous', measuredNodes);
  const staleFrame = [...frames.values()][0]!;
  await renderCanvas('current', emptyNodes);
  act(() => { staleFrame(16); });
  expect(reports).toBe(0);
  expect(frames.size).toBe(1);
  renderFrame();
  expect(reports).toBe(1);
});

it('cancels the pending frame when the document unloads', async () => {
  await renderCanvas('document', measuredNodes);
  const staleFrame = [...frames.values()][0]!;
  await renderCanvas(null, emptyNodes);
  expect(frames.size).toBe(0);
  act(() => { staleFrame(16); });
  expect(reports).toBe(0);
});

it('cancels the pending frame when current nodes lose initialization', async () => {
  await renderCanvas('document', measuredNodes);
  const staleFrame = [...frames.values()][0]!;
  await renderCanvas('document', unmeasuredNodes);
  expect(frames.size).toBe(0);
  act(() => { staleFrame(16); });
  expect(reports).toBe(0);
});

it('never publishes a cancelled frame after unmount', async () => {
  await renderCanvas('document', measuredNodes);
  const staleFrame = [...frames.values()][0]!;
  await act(async () => { root.unmount(); });
  isMounted = false;
  expect(frames.size).toBe(0);
  act(() => { staleFrame(16); });
  expect(reports).toBe(0);
});
