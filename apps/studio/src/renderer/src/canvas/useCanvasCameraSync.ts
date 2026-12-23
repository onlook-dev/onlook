import { useEffect } from 'react';
import type { CanvasCamera, CanvasZoomAction, Rect } from '@studio/events';
import { cameraRevealingNode, cameraShowingNode, type CameraControls } from './camera.js';
import { flyToPolicy } from './flyTo.js';
import type { PanelCover } from './panelCover.js';
import type { CanvasFlowNode } from './model.js';
import { setCanvasCenterSource, setCanvasZoomSource } from './gestures.js';
import { isCameraTaken, useCanvasStore } from './store.js';
import { studio } from '../bridge.js';
import { personMovedCamera } from './agentCursor/personCamera.js';

interface ZoomCommandControls {
  zoomIn: () => void;
  zoomOut: () => void;
  zoomActual: () => void;
  fitAll: () => void;
  fitSelection: () => void;
}

export function runCanvasZoomAction(
  action: CanvasZoomAction,
  controls: ZoomCommandControls,
): void {
  if (action === 'in') controls.zoomIn();
  else if (action === 'out') controls.zoomOut();
  else if (action === 'reset') controls.zoomActual();
  else if (action === 'fit') controls.fitAll();
  else controls.fitSelection();
}

/** The box the request names, once the canvas is showing it; `null` while it is not. */
export function canvasFlyToBox(
  request: { id: string } | null,
  nodes: readonly CanvasFlowNode[],
): Rect | null {
  if (!request) return null;
  const node = nodes.find((candidate) => candidate.id === request.id);
  if (!node) return null;
  return { ...node.position, width: node.width ?? 0, height: node.height ?? 0 };
}

const REVEAL_MARGIN = 0.8;
const FLY_MS = 400;

/** The current zoom, or less if the box would not fit the pane (ONL-2593). */
function revealZoom(zoom: number, pane: { width: number; height: number }, width: number, height: number): number {
  if (width <= 0 || height <= 0 || pane.width <= 0 || pane.height <= 0) return zoom;
  return Math.min(zoom, (pane.width * REVEAL_MARGIN) / width, (pane.height * REVEAL_MARGIN) / height);
}

export function useCanvasCameraSync(options: {
  nodes: readonly CanvasFlowNode[];
  flyTo: ReturnType<typeof useCanvasStore.getState>['flyTo'];
  cover: PanelCover;
  fitRequest: { seq: number; animate?: true } | null;
  viewportRequest: { camera: CanvasCamera; seq: number } | null;
  getViewport: () => { x: number; y: number; zoom: number };
  setCenter: (x: number, y: number, options: { zoom: number; duration: number }) => unknown;
  setViewport: (camera: CanvasCamera, options: { duration: number }) => unknown;
  zoomIn: (options: { duration: number }) => unknown;
  zoomOut: (options: { duration: number }) => unknown;
  zoomTo: (zoom: number, options: { duration: number }) => unknown;
  camera: CameraControls;
}): void {
  const {
    nodes,
    flyTo,
    cover: { start: coverStart, end: coverEnd },
    fitRequest,
    viewportRequest,
    getViewport,
    setCenter,
    setViewport,
    zoomIn,
    zoomOut,
    zoomTo,
    camera: { fitAll, placeOnOpen, fitSelection },
  } = options;

  useEffect(() => {
    setCanvasZoomSource(() => getViewport().zoom);
    return () => setCanvasZoomSource(null);
  }, [getViewport]);

  useEffect(() => {
    setCanvasCenterSource(() => {
      const pane = document.querySelector('.react-flow');
      if (pane === null) return null;
      const { width, height } = pane.getBoundingClientRect();
      const { x, y, zoom } = getViewport();
      return { x: (width / 2 - x) / zoom, y: (height / 2 - y) / zoom };
    });
    return () => setCanvasCenterSource(null);
  }, [getViewport]);

  // Nodes are a dependency, not a guard read once: the request is raised with the document that carries them, and the placement reads their boxes.
  useEffect(() => {
    if (fitRequest === null || nodes.length === 0) return;
    placeOnOpen(nodes, { duration: fitRequest.animate === true ? FLY_MS : 0 });
    useCanvasStore.getState().noteFitted(fitRequest.seq);
  }, [fitRequest, nodes, placeOnOpen]);

  // Zero duration: a page switch restores where the user was, and an animated pan there reads as the app moving on its own (ONL-2488).
  useEffect(() => {
    if (viewportRequest === null) return;
    void setViewport(viewportRequest.camera, { duration: 0 });
    useCanvasStore.getState().noteViewportSet(viewportRequest.seq);
  }, [viewportRequest, setViewport]);

  useEffect(() => {
    if (flyTo === null) return;
    const { endsFollowing, whenMissing } = flyToPolicy(flyTo.by);
    const done = (): void => useCanvasStore.getState().noteFlownTo(flyTo.seq);
    const giveUpIfAsked = (): void => {
      if (whenMissing === 'give-up') done();
    };
    // Read again here: the request was raised an update ago, and a hand that reached the canvas since owns the camera (ONL-3616).
    if (flyTo.by === 'onlook' && isCameraTaken(useCanvasStore.getState())) {
      done();
      return;
    }
    const box = canvasFlyToBox(flyTo, nodes);
    // Not on the canvas yet: the request waits for it to arrive, or gives up.
    if (box === null) {
      giveUpIfAsked();
      return;
    }
    if (endsFollowing === 'at-once') personMovedCamera('pan');
    const paneRect = (): DOMRect | undefined =>
      document.querySelector('.react-flow')?.getBoundingClientRect();
    const current = getViewport();
    if (flyTo.move === 'pan' || flyTo.move === 'pan-to-fit') {
      // A pan is measured against the pane it has to land inside, so without one it waits.
      const pane = paneRect();
      if (pane == null) {
        giveUpIfAsked();
        return;
      }
      const showing = flyTo.move === 'pan-to-fit' ? cameraShowingNode : cameraRevealingNode;
      const next = showing(current, box, pane, { start: coverStart, end: coverEnd });
      if (next.x !== current.x || next.y !== current.y || next.zoom !== current.zoom) {
        if (endsFollowing === 'if-moved') personMovedCamera('pan');
        // A pan the person asked for lands at once; one that changes the zoom is flown, so they see where the view went.
        void setViewport(next, { duration: flyTo.move === 'pan' ? 0 : FLY_MS });
      }
      done();
      return;
    }
    const fitting = flyTo.move === 'center-to-fit' ? paneRect() : undefined;
    void setCenter(box.x + box.width / 2, box.y + box.height / 2, {
      zoom: fitting == null ? current.zoom : revealZoom(current.zoom, fitting, box.width, box.height),
      duration: FLY_MS,
    });
    done();
  }, [flyTo, nodes, setCenter, getViewport, setViewport, coverStart, coverEnd]);

  useEffect(
    () =>
      studio().onCanvasZoom(({ action }) => {
        personMovedCamera('zoom');
        const commandOptions = { duration: 150 };
        runCanvasZoomAction(action, {
          zoomIn: () => void zoomIn(commandOptions),
          zoomOut: () => void zoomOut(commandOptions),
          zoomActual: () => void zoomTo(1, commandOptions),
          fitAll,
          fitSelection,
        });
      }),
    [zoomIn, zoomOut, zoomTo, fitAll, fitSelection],
  );
}
