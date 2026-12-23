// The ⌘ zoom chords are main's (`main/zoomChords.ts`, over `canvas:zoom`), the only seat that hears a focused guest; a ⌘ binding here fires twice (ONL-1989).

import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useReactFlow, useStoreApi } from '@xyflow/react';

import type { PanelsState, Rect } from '@studio/events';

import { REGION } from '../layout.js';
import { usePanelsStore } from '../panels/store.js';
import { leftOverlayWidth, type LeftPanelView } from '../rail/leftPanel.js';
import { ZOOM_BOUNDS, type CanvasFlowNode } from './model.js';
import { pageOpenCamera } from './mountFit.js';
import { personCameraControls } from './agentCursor/personCamera.js';
import { useCanvasStore } from './store.js';
import type { PanelCover } from './panelCover.js';

// The canvas places itself only for what a document opens with, and for a frame arriving on an empty one; `mountFit.ts` holds both rules (ONL-2486).
const FIT_MARGIN = 48;
// A bare number in `padding` is a fraction of the viewport: `left: 259` once asked for 259 viewports and pinned the fit at minimum zoom.
const px = (n: number): `${number}px` => `${String(n)}px` as `${number}px`;

/** The left inset is the RAIL plus the open panel: without the rail every fit and every centre-on-selection rests a rail's width under it (ONL-2563). */
export const restingInsets = (rest: { view: LeftPanelView; panels: PanelsState }) => ({
  left: leftOverlayWidth(rest.view, rest.panels) + FIT_MARGIN,
  right: rest.panels.end + FIT_MARGIN,
  top: REGION.topBar + REGION.modeBand + FIT_MARGIN,
  bottom: REGION.canvasToolbar + FIT_MARGIN,
});

export const restingFitOptions = (rest: { view: LeftPanelView; panels: PanelsState }) => {
  const inset = restingInsets(rest);
  return {
    // 0.9 by eye.
    maxZoom: 0.9,
    padding: { left: px(inset.left), right: px(inset.right), top: px(inset.top), bottom: px(inset.bottom) },
  };
};

const restingNow = () => ({ view: useCanvasStore.getState().leftPanelView, panels: usePanelsStore.getState() });

/** Read at fire time: captured at render they go stale under a panel drag or a view switch. */
export const restingFitNow = (): ReturnType<typeof restingFitOptions> => restingFitOptions(restingNow());
export const restingInsetsNow = (): ReturnType<typeof restingInsets> => restingInsets(restingNow());

const MOVE_MS = 250;

export interface Camera {
  x: number;
  y: number;
  zoom: number;
}

/** Where an object may sit: the pane past the panels, the bands and the margin. */
function paneBounds(pane: { width: number; height: number }, cover: PanelCover): {
  minX: number; maxX: number; minY: number; maxY: number;
} {
  return {
    minX: cover.start + FIT_MARGIN,
    maxX: pane.width - cover.end - FIT_MARGIN,
    minY: REGION.topBar + REGION.modeBand + FIT_MARGIN,
    maxY: pane.height - REGION.canvasToolbar - FIT_MARGIN,
  };
}

export function cameraRevealingNode(
  camera: Camera,
  node: Rect,
  pane: { width: number; height: number },
  cover: PanelCover,
): Camera {
  const shift = (start: number, size: number, min: number, max: number): number => {
    if (max <= min) return 0;
    const end = start + size;
    if (size > max - min) {
      if (start > min) return min - start;
      if (end < max) return max - end;
    } else {
      if (start < min) return min - start;
      if (end > max) return max - end;
    }
    return 0;
  };
  const room = paneBounds(pane, cover);
  return {
    ...camera,
    x: camera.x + shift(camera.x + node.x * camera.zoom, node.width * camera.zoom, room.minX, room.maxX),
    y: camera.y + shift(camera.y + node.y * camera.zoom, node.height * camera.zoom, room.minY, room.maxY),
  };
}

/** The reveal for an object that has to come into view whole: the person's zoom where it fits that room, lowered only as far as it has to be and never raised, then the shortest pan (ONL-3616). */
export function cameraShowingNode(
  camera: Camera,
  node: Rect,
  pane: { width: number; height: number },
  cover: PanelCover,
): Camera {
  const bounds = paneBounds(pane, cover);
  const room = { width: bounds.maxX - bounds.minX, height: bounds.maxY - bounds.minY };
  // Clamped where the canvas clamps: a zoom the pane would refuse leaves the pan below measuring against one it never took.
  const fitted = node.width > 0 && node.height > 0 && room.width > 0 && room.height > 0
    ? Math.max(ZOOM_BOUNDS.min, Math.min(camera.zoom, room.width / node.width, room.height / node.height))
    : camera.zoom;
  // A zoom of zero, NaN or Infinity draws a canvas React Flow cannot pan back from.
  const zoom = Number.isFinite(fitted) && fitted > 0 ? fitted : camera.zoom;
  // Anchored on the object's own corner, so the zoom alone leaves it where it stands.
  const anchored = zoom === camera.zoom ? camera : {
    zoom,
    x: camera.x + node.x * (camera.zoom - zoom),
    y: camera.y + node.y * (camera.zoom - zoom),
  };
  return cameraRevealingNode(anchored, node, pane, cover);
}

// The full cover delta preserves the frame's left-edge clearance (ONL-2563).
export function cameraFollowingCover(camera: Camera, moved: number): Camera {
  return { ...camera, x: camera.x + moved };
}

// Panel visibility changes do not move the camera (ONL-2563).
export function useCameraFollowsLeftPanel(): void {
  const { getViewport, setViewport } = useReactFlow();
  const view = useCanvasStore((state) => state.leftPanelView);
  const cover = usePanelsStore((state) => leftOverlayWidth(view, state));
  const drawn = useRef(cover);

  useEffect(() => {
    const moved = cover - drawn.current;
    drawn.current = cover;
    if (moved === 0) return;
    void setViewport(cameraFollowingCover(getViewport(), moved), { duration: 0 });
  }, [cover, getViewport, setViewport]);
}

export interface CameraControls {
  fitAll: () => void;
  /** The canvas placing itself over the nodes: instant as a document or a page opens, because a fly-in there reads as the app moving on its own (ONL-2486), and flown for the agent's first object (ONL-2960). Takes the nodes it is placing over, which `fitView` would have to have measured first (ONL-2488). */
  placeOnOpen: (nodes: readonly CanvasFlowNode[], options?: { duration: number }) => void;
  fitSelection: () => void;
  zoomIn: () => void;
  zoomOut: () => void;
  zoomActual: () => void;
}

export function useCameraControls(): CameraControls {
  const { fitView, setViewport, zoomIn, zoomOut, zoomTo } = useReactFlow();
  const storeApi = useStoreApi();

  const fitTo = useCallback(
    (duration: number) => {
      void fitView({ ...restingFitNow(), duration });
    },
    [fitView],
  );
  const fitAll = useCallback(() => fitTo(MOVE_MS), [fitTo]);
  const placeOnOpen = useCallback(
    (nodes: readonly CanvasFlowNode[], { duration }: { duration: number } = { duration: 0 }) => {
      const { width, height, minZoom } = storeApi.getState();
      const options = restingFitNow();
      const camera = pageOpenCamera({
        boxes: nodes.map((node) => ({
          x: node.position.x,
          y: node.position.y,
          width: node.width ?? 0,
          height: node.height ?? 0,
        })),
        viewport: { width, height },
        zoom: { min: minZoom, max: options.maxZoom },
        padding: options.padding,
      });
      // Nothing placeable — no pane yet, or boxes with no area. The library's own fit is the better answer.
      if (camera === null) {
        fitTo(duration);
        return;
      }
      void setViewport(camera, { duration });
    },
    [fitTo, setViewport, storeApi],
  );

  const fitSelection = useCallback(() => {
    const selected = storeApi.getState().nodes.filter((node) => node.selected);
    void fitView({
      ...restingFitNow(),
      duration: MOVE_MS,
      ...(selected.length > 0 ? { nodes: selected } : {}),
    });
  }, [fitView, storeApi]);

  return useMemo(
    () =>
      personCameraControls({
        fitAll,
        placeOnOpen,
        fitSelection,
        zoomIn: () => void zoomIn({ duration: MOVE_MS }),
        zoomOut: () => void zoomOut({ duration: MOVE_MS }),
        zoomActual: () => void zoomTo(1, { duration: MOVE_MS }),
      }),
    [fitAll, placeOnOpen, fitSelection, zoomIn, zoomOut, zoomTo],
  );
}
