import { LAYER } from '../../overlay/layers.js';
import type { Box } from './motion.js';
import type { Mark } from './stage.js';

const RING_PX = 1.5;
const RADIUS_PX = 6;

/** A teal box drawn in the canvas's own viewport layer, so it pans and zooms with the objects. */
export function canvasMark(box: Box, zoom: number): Mark {
  const layer = document.querySelector('.react-flow__viewport-portal');
  const div = document.createElement('div');
  div.setAttribute('data-testid', 'outside-agent-mark');
  const scale = 1 / Math.max(zoom, 0.01);
  Object.assign(div.style, {
    position: 'absolute',
    zIndex: String(LAYER.canvasOverlay),
    pointerEvents: 'none',
    boxSizing: 'border-box',
    transformOrigin: 'center',
    borderRadius: `${String(RADIUS_PX * scale)}px`,
    boxShadow: `inset 0 0 0 ${String(RING_PX * scale)}px var(--color-accent)`,
    background: 'color-mix(in srgb, var(--color-accent) 7%, transparent)',
  });
  const place = (next: Box): void => {
    div.style.left = `${String(next.x)}px`;
    div.style.top = `${String(next.y)}px`;
    div.style.width = `${String(Math.max(0, next.width))}px`;
    div.style.height = `${String(Math.max(0, next.height))}px`;
  };
  place(box);
  layer?.append(div);
  return {
    place,
    opacity: (value) => {
      div.style.opacity = String(value);
    },
    scale: (value) => {
      div.style.scale = String(value);
    },
    remove: () => div.remove(),
  };
}
