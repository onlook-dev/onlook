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

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const paneBox = (transform: ViewportTransform, pane: PaneSize): Box => {
  const [x, y, zoom] = transform;
  const left = -x / zoom;
  const top = -y / zoom;
  return { left, top, right: left + pane.width / zoom, bottom: top + pane.height / zoom };
};

const nodeBox = (node: VisibilityNode): Box => ({
  left: node.position.x,
  top: node.position.y,
  right: node.position.x + (node.width ?? 0),
  bottom: node.position.y + (node.height ?? 0),
});

const overlaps = (node: Box, pane: Box): boolean =>
  node.left < pane.right && node.right > pane.left && node.top < pane.bottom && node.bottom > pane.top;

const within = (node: Box, pane: Box): boolean =>
  node.left >= pane.left && node.right <= pane.right && node.top >= pane.top && node.bottom <= pane.bottom;

const fits = (node: Box, pane: Box): boolean =>
  node.right - node.left <= pane.right - pane.left && node.bottom - node.top <= pane.bottom - pane.top;

// An unmeasured pane answers false on purpose: the caller keeps the recenter affordance up rather than assert a visibility it cannot measure (ONL-1979).
const nothingToRead = (nodes: readonly VisibilityNode[], pane: PaneSize): boolean =>
  nodes.length === 0 || pane.width === 0 || pane.height === 0;

export function hasVisibleNodes(
  nodes: readonly VisibilityNode[],
  transform: ViewportTransform,
  pane: PaneSize,
): boolean {
  if (nothingToRead(nodes, pane)) return false;
  const view = paneBox(transform, pane);
  return nodes.some((node) => overlaps(nodeBox(node), view));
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
  const view = paneBox(transform, pane);
  return nodes.some((node) => {
    const box = nodeBox(node);
    return overlaps(box, view) && !within(box, view) && fits(box, view);
  });
}
