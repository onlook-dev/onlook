import { useEffect } from 'react';
import type { CanvasCamera, CanvasZoomAction, Rect } from '@studio/events';
import { cameraRevealingNode, cameraShowingNode, type CameraControls } from './camera.js';
import type { PanelCover } from './panelCover.js';
import type { CanvasFlowNode } from './model.js';
import { setCanvasCenterSource, setCanvasZoomSource } from './gestures.js';
import { useCanvasStore, type CanvasFlyMove } from './store.js';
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

/** Where the request's object is, once the array carries it: a node that has not arrived yet leaves the request standing (ONL-2488). */
export function canvasFlyToBox(
  request: { id: string; seq: number } | null,
  nodes: readonly CanvasFlowNode[],
): Rect | null {
  if (!request) return null;
  const node = nodes.find((candidate) => candidate.id === request.id);
  if (!node) return null;
  return { x: node.position.x, y: node.position.y, width: node.width ?? 0, height: node.height ?? 0 };
}

const REVEAL_MARGIN = 0.8;
const FLY_MS = 400;

/** The current zoom, or less if the box would not fit the pane (ONL-2593). */
function revealZoom(zoom: number, pane: { width: number; height: number }, width: number, height: number): number {
  if (width <= 0 || height <= 0 || pane.width <= 0 || pane.height <= 0) return zoom;
  return Math.min(zoom, (pane.width * REVEAL_MARGIN) / width, (pane.height * REVEAL_MARGIN) / height);
}

/** What one fly request comes to: `unmeasured` found no pane to measure and leaves the request standing, `spent` found the object already on screen and consumes it. */
export type CanvasFlyCommand =
  | { phase: 'unmeasured' }
  | { phase: 'spent' }
  | { phase: 'panned'; camera: CanvasCamera }
  | { phase: 'flown'; center: { x: number; y: number }; zoom: number };

export function canvasFlyCommand(
  move: CanvasFlyMove,
  box: Rect,
  view: {
    camera: CanvasCamera;
    /** Read only by the moves that measure: a plain centre asks the layout for nothing. */
    measurePane: () => { width: number; height: number } | null;
    cover: PanelCover;
  },
): CanvasFlyCommand {
  const { camera, measurePane, cover } = view;
  if (move === 'pan' || move === 'pan-to-fit') {
    const pane = measurePane();
    if (pane === null) return { phase: 'unmeasured' };
    const next = move === 'pan-to-fit'
      ? cameraShowingNode(camera, box, pane, cover)
      : cameraRevealingNode(camera, box, pane, cover);
    if (next.x === camera.x && next.y === camera.y && next.zoom === camera.zoom) return { phase: 'spent' };
    return { phase: 'panned', camera: next };
  }
  const pane = move === 'center-to-fit' ? measurePane() : null;
  return {
    phase: 'flown',
    center: { x: box.x + box.width / 2, y: box.y + box.height / 2 },
    zoom: pane === null ? camera.zoom : revealZoom(camera.zoom, pane, box.width, box.height),
  };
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
    useCanvasStore.getState().noteFitted();
  }, [fitRequest, nodes, placeOnOpen]);

  // Zero duration: a page switch restores where the user was, and an animated pan there reads as the app moving on its own (ONL-2488).
  useEffect(() => {
    if (viewportRequest === null) return;
    void setViewport(viewportRequest.camera, { duration: 0 });
    useCanvasStore.getState().noteViewportSet();
  }, [viewportRequest, setViewport]);

  useEffect(() => {
    const box = canvasFlyToBox(flyTo, nodes);
    const fromDesigns = flyTo?.source === 'designs';
    if (flyTo === null || box === null) {
      if (fromDesigns) useCanvasStore.getState().noteFlownTo();
      return;
    }
    if (!fromDesigns) personMovedCamera('pan');
    const command = canvasFlyCommand(flyTo.move, box, {
      camera: getViewport(),
      measurePane: () => document.querySelector('.react-flow')?.getBoundingClientRect() ?? null,
      cover: { start: coverStart, end: coverEnd },
    });
    switch (command.phase) {
      case 'unmeasured':
        if (fromDesigns) useCanvasStore.getState().noteFlownTo();
        return;
      case 'panned':
        if (fromDesigns) personMovedCamera('pan');
        void setViewport(command.camera, { duration: 0 });
        break;
      case 'flown':
        void setCenter(command.center.x, command.center.y, { zoom: command.zoom, duration: FLY_MS });
        break;
      case 'spent':
        break;
    }
    useCanvasStore.getState().noteFlownTo();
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
