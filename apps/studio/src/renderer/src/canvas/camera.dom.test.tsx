import { afterEach, expect, test } from 'bun:test';
import { takeComplaints } from '../testing/dom.js';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ReactFlowProvider } from '@xyflow/react';
import { resetPanelsStoreForTesting, usePanelsStore } from '../panels/store.js';
import { useCameraFollowsLeftPanel } from './camera.js';
import { useCanvasStore } from './store.js';

let root: Root | undefined;
let container: HTMLDivElement | undefined;
const initialView = useCanvasStore.getState().leftPanelView;

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  container?.remove();
  root = undefined;
  container = undefined;
  resetPanelsStoreForTesting();
  useCanvasStore.setState({ leftPanelView: initialView });
  expect(takeComplaints()).toEqual([]);
});

test('the mounted camera follows only the width of the visible left panel', async () => {
  useCanvasStore.setState({ leftPanelView: 'designs' });
  usePanelsStore.setState({ sidebar: 260, end: 300, code: 640 });
  let renders = 0;
  function CameraFollower() {
    useCameraFollowsLeftPanel();
    renders += 1;
    return null;
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<ReactFlowProvider><CameraFollower /></ReactFlowProvider>); });
  const mounted = renders;
  expect(mounted).toBeGreaterThan(0);

  for (let move = 1; move <= 10; move += 1) {
    await act(async () => { usePanelsStore.setState({ end: 300 + move, code: 640 + move }); });
  }
  expect(renders).toBe(mounted);

  await act(async () => { usePanelsStore.setState({ sidebar: 300 }); });
  expect(renders).toBe(mounted + 1);
  await act(async () => { useCanvasStore.setState({ leftPanelView: 'code' }); });
  const showingCode = renders;
  expect(showingCode).toBeGreaterThan(mounted + 1);

  for (let move = 1; move <= 10; move += 1) {
    await act(async () => { usePanelsStore.setState({ end: 320 + move, sidebar: 300 + move }); });
  }
  expect(renders).toBe(showingCode);
  await act(async () => { usePanelsStore.setState({ code: 700 }); });
  expect(renders).toBe(showingCode + 1);
});
