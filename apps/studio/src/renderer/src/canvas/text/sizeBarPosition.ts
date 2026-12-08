import type { CSSProperties } from 'react';
import { REGION } from '../../layout.js';
import { safeScale } from '../frame/geometry.js';
import { inlineAnchorPoint, type FlowBox } from '../inlinePlacement.js';
import type { PanelCover } from '../panelCover.js';

const EDGE_GAP = 8;
const EXTRA_GAP = 6;

export function textSizeBarPosition(
  box: FlowBox,
  viewport: { x: number; y: number; zoom: number },
  pane: { width: number; height: number },
  cover: PanelCover,
): CSSProperties {
  const scale = safeScale(viewport.zoom);
  const point = inlineAnchorPoint(box, 'above', scale);
  const top = point.top - EXTRA_GAP / scale;
  const screenX = viewport.x + point.left * scale;
  const screenY = viewport.y + top * scale;
  const leftEdge = cover.start + EDGE_GAP;
  const rightEdge = pane.width - cover.end - EDGE_GAP;
  const topEdge = REGION.topBar + REGION.modeBand + EDGE_GAP;
  const bottomEdge = pane.height - REGION.canvasToolbar - EDGE_GAP;
  return {
    left: point.left,
    top,
    width: 'max-content',
    maxWidth: Math.max(0, rightEdge - leftEdge),
    maxHeight: Math.max(0, bottomEdge - topEdge),
    transform: `scale(${String(1 / scale)}) translate(clamp(${String(leftEdge - screenX)}px, -50%, calc(${String(rightEdge - screenX)}px - 100%)), clamp(${String(topEdge - screenY)}px, -100%, calc(${String(bottomEdge - screenY)}px - 100%)))`,
    transformOrigin: '0 0',
  };
}
