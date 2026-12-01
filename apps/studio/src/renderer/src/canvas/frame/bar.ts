import { FRAME_CHROME_ABOVE, isChromeVisible } from './geometry.js';

/** A hair over the bar's own height, so it never lands on the ring the Frame above wears. */
const MARGIN = 2;

/** Screen px of clear space a bar needs above its Frame's top edge. */
export const BAR_CLEARANCE = FRAME_CHROME_ABOVE + MARGIN;

export type FrameBarPhase =
  /** Drawn in the gap above the Frame, where the design puts it. */
  | 'shown'
  /** Away, because the Frame is too small on screen to carry one. */
  | 'small'
  /** Away, because it would stand over the Frame above (ONL-3413). */
  | 'clear';

/** The bar is the Frame's whole toolbar, so a Frame the user is working in keeps it over a neighbour rather than losing its controls (ONL-3413). */
export function frameBarPhase(frame: {
  /** Canvas px to the Frame above this one; `Infinity` when none is. */
  clearanceAbove: number;
  zoom: number;
  isSelected: boolean;
  isHovered: boolean;
  isEditingAddress: boolean;
  isDragging: boolean;
}): FrameBarPhase {
  if (!isChromeVisible({ zoom: frame.zoom, isSelected: frame.isSelected })) return 'small';
  const isHeld =
    frame.isSelected || frame.isHovered || frame.isEditingAddress || frame.isDragging;
  if (isHeld || frame.clearanceAbove * frame.zoom >= BAR_CLEARANCE) return 'shown';
  return 'clear';
}

export interface BarBox {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Canvas px from each box's top edge to the nearest box above it in its column; `Infinity` when none is. */
export function clearancesAbove(boxes: readonly BarBox[]): Map<string, number> {
  const clearances = new Map<string, number>();
  for (const box of boxes) {
    let clearance = Infinity;
    for (const other of boxes) {
      if (other.y >= box.y || other.x >= box.x + box.width || other.x + other.width <= box.x) {
        continue;
      }
      clearance = Math.min(clearance, box.y - (other.y + other.height));
    }
    clearances.set(box.id, clearance);
  }
  return clearances;
}

/** What a bar can stand over: the surfaces that show a page, never a Section's band or a label. */
interface LayoutNode {
  id: string;
  type?: string;
  hidden?: boolean;
  position: { x: number; y: number };
  width?: number | null;
  height?: number | null;
  measured?: { width?: number; height?: number };
}

const COVERABLE = new Set(['frame', 'artifact']);

const MEASURED = new WeakMap<object, Map<string, number>>();

/** One pass per layout, shared: a camera tick reuses it, and a scan per Frame per update costs O(n²) (ONL-3413). */
export function barClearances(nodes: readonly LayoutNode[]): Map<string, number> {
  const held = MEASURED.get(nodes);
  if (held !== undefined) return held;
  const boxes: BarBox[] = [];
  for (const node of nodes) {
    if (node.hidden === true || node.type === undefined || !COVERABLE.has(node.type)) continue;
    boxes.push({
      id: node.id,
      x: node.position.x,
      y: node.position.y,
      width: node.width ?? node.measured?.width ?? 0,
      height: node.height ?? node.measured?.height ?? 0,
    });
  }
  const clearances = clearancesAbove(boxes);
  MEASURED.set(nodes, clearances);
  return clearances;
}

export function clearanceAbove(nodes: readonly LayoutNode[], id: string): number {
  return barClearances(nodes).get(id) ?? Infinity;
}
