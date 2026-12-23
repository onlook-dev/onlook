import { intersects, type Rect } from '@studio/events';

export interface VisibilityNode {
  position: { x: number; y: number };
  width?: number | null;
  height?: number | null;
}

/** React Flow's store transform: `[translateX, translateY, zoom]`. */
export type ViewportTransform = readonly [number, number, number];

export interface PaneSize {
  width: number;
  height: number;
}

const paneRect = (transform: ViewportTransform, pane: PaneSize): Rect => {
  const [x, y, zoom] = transform;
  return { x: -x / zoom, y: -y / zoom, width: pane.width / zoom, height: pane.height / zoom };
};

const nodeRect = (node: VisibilityNode): Rect => ({
  x: node.position.x,
  y: node.position.y,
  width: node.width ?? 0,
  height: node.height ?? 0,
});

const within = (node: Rect, pane: Rect): boolean =>
  node.x >= pane.x
  && node.x + node.width <= pane.x + pane.width
  && node.y >= pane.y
  && node.y + node.height <= pane.y + pane.height;

const fits = (node: Rect, pane: Rect): boolean =>
  node.width <= pane.width && node.height <= pane.height;

// An unmeasured pane answers false on purpose: the caller keeps the recenter affordance up rather than assert a visibility it cannot measure (ONL-1979).
const nothingToRead = (nodes: readonly VisibilityNode[], pane: PaneSize): boolean =>
  nodes.length === 0 || pane.width === 0 || pane.height === 0;

export function hasVisibleNodes(
  nodes: readonly VisibilityNode[],
  transform: ViewportTransform,
  pane: PaneSize,
): boolean {
  if (nothingToRead(nodes, pane)) return false;
  const view = paneRect(transform, pane);
  return nodes.some((node) => intersects(nodeRect(node), view));
}

/**
 * A node the pane cuts in two although it would fit whole. One too large for the pane at this zoom is one the person
 * came close to, and one entirely off screen is where they panned away from; neither is the canvas cutting it (ONL-3728).
 */
export function hasClippedNodes(
  nodes: readonly VisibilityNode[],
  transform: ViewportTransform,
  pane: PaneSize,
): boolean {
  if (nothingToRead(nodes, pane)) return false;
  const view = paneRect(transform, pane);
  return nodes.some((node) => {
    const rect = nodeRect(node);
    return intersects(rect, view) && !within(rect, view) && fits(rect, view);
  });
}
