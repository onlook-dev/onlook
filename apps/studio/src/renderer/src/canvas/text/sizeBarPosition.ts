import type { CSSProperties } from 'react';
import { REGION } from '../../layout.js';
import { safeScale } from '../frame/geometry.js';
import { anchorPaneBand, INLINE_NO_FRAME, inlineAnchorPoint, inlinePlacementFor, type FlowBox } from '../inlinePlacement.js';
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
  const leftEdge = cover.start + EDGE_GAP;
  const rightEdge = pane.width - cover.end - EDGE_GAP;
  const topEdge = REGION.topBar + REGION.modeBand + EDGE_GAP;
  const bottomEdge = pane.height - REGION.canvasToolbar - EDGE_GAP;
  const band = anchorPaneBand(box, { ...viewport, zoom: scale });
  const placement = inlinePlacementFor({ top: band.top - topEdge, bottom: band.bottom - topEdge, paneHeight: bottomEdge - topEdge, ...INLINE_NO_FRAME });
  const point = inlineAnchorPoint(box, placement, scale);
  const top = point.top + (placement === 'above' ? -EXTRA_GAP : EXTRA_GAP) / scale;
  const screenX = viewport.x + point.left * scale;
  const screenY = viewport.y + top * scale;
  const verticalOrigin = placement === 'above' ? '-100%' : '0px';
  return {
    left: point.left,
    top,
    width: 'max-content',
    maxWidth: Math.max(0, rightEdge - leftEdge),
    maxHeight: Math.max(0, bottomEdge - topEdge),
    transform: `scale(${String(1 / scale)}) translate(clamp(${String(leftEdge - screenX)}px, -50%, calc(${String(rightEdge - screenX)}px - 100%)), clamp(${String(topEdge - screenY)}px, ${verticalOrigin}, calc(${String(bottomEdge - screenY)}px - 100%)))`,
    transformOrigin: '0 0',
  };
}
