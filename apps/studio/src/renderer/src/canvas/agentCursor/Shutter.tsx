import { useCallback } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useStore as useFlowStore, ViewportPortal } from '@xyflow/react';
import { LAYER } from '../../overlay/layers.js';
import { useCanvasStore } from '../store.js';
import { currentPageOf, shutterBoxOn } from './geometry.js';
import { endShutter, useAgentCursorStore } from './store.js';

const SHUTTER_MS = 400;
const RING_PX = 3;
const RADIUS_PX = 6;

/** A teal ring on the Frame a capture just answered for, fading out: the flash of a camera. Opacity only, so it stays under Reduce motion. */
export function AgentShutter(): React.JSX.Element | null {
  const shutter = useAgentCursorStore((state) => state.shutter);
  const box = useCanvasStore(
    useShallow((state) => (shutter === null || state.doc === null ? null : shutterBoxOn(state.doc, currentPageOf(state.doc, state.currentPageId), shutter.nodeId))),
  );
  const zoom = useFlowStore((state) => state.transform[2]);
  const seq = shutter?.seq;
  const fade = useCallback(
    (element: HTMLDivElement | null) => {
      if (element === null || seq === undefined) return;
      const animation = element.animate([{ opacity: 1 }, { opacity: 0 }], { duration: SHUTTER_MS, easing: 'cubic-bezier(0.2, 0, 0, 1)', fill: 'forwards' });
      const done = (): void => endShutter(seq);
      animation.finished.then(done, done);
      const backstop = setTimeout(done, SHUTTER_MS * 3);
      return () => {
        clearTimeout(backstop);
        animation.cancel();
      };
    },
    [seq],
  );
  if (shutter === null || box === null) return null;
  const scale = 1 / Math.max(zoom, 0.01);
  return (
    <ViewportPortal>
      <ShutterRing key={shutter.seq} ref={fade} box={box} scale={scale} nodeId={shutter.nodeId} />
    </ViewportPortal>
  );
}

export function ShutterRing({ box, scale, nodeId, ref }: {
  box: { x: number; y: number; width: number; height: number };
  /** Holds the ring at screen size on a zoomed canvas. */
  scale: number;
  nodeId: string;
  ref?: React.Ref<HTMLDivElement>;
}): React.JSX.Element {
  return (
    <div
      ref={ref}
      data-testid="outside-agent-shutter"
      data-node-id={nodeId}
      style={{
        position: 'absolute',
        zIndex: LAYER.canvasOverlay,
        left: box.x,
        top: box.y,
        width: box.width,
        height: box.height,
        borderRadius: RADIUS_PX * scale,
        boxShadow: `0 0 0 ${String(RING_PX * scale)}px var(--color-accent)`,
        pointerEvents: 'none',
      }}
    />
  );
}
