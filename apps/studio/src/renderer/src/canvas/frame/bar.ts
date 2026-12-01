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
  /** An element inside the Frame is picked, so the Frame is armed without being selected. */
  isFocused: boolean;
  isEditingAddress: boolean;
  isDragging: boolean;
}): FrameBarPhase {
  // A gesture living in the bar outranks the zoom floor: a blurred address field abandons the typed URL, and the handle would go out from under the pointer (ONL-3413).
  if (frame.isEditingAddress || frame.isDragging) return 'shown';
  if (!isChromeVisible({ zoom: frame.zoom, isSelected: frame.isSelected })) return 'small';
  const isHeld = frame.isSelected || frame.isHovered || frame.isFocused;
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

/** Where a node is drawn, when that is not where its wrapper sits: an ⌥-drag's source stays planted while React Flow moves it (ONL-2128). */
export type PlantedPositions = ReadonlyMap<string, { x: number; y: number }> | null;

const MEASURED = new WeakMap<
  object,
  { planted: PlantedPositions; clearances: Map<string, number> }
>();

/** One pass per layout, shared: a camera tick reuses it, and a scan per Frame per update costs O(n²) (ONL-3413). */
export function barClearances(
  nodes: readonly LayoutNode[],
  planted: PlantedPositions = null,
): Map<string, number> {
  const held = MEASURED.get(nodes);
  if (held !== undefined && held.planted === planted) return held.clearances;
  const boxes: BarBox[] = [];
  for (const node of nodes) {
    if (node.hidden === true || node.type === undefined || !COVERABLE.has(node.type)) continue;
    const at = planted?.get(node.id) ?? node.position;
    boxes.push({
      id: node.id,
      x: at.x,
      y: at.y,
      width: node.width ?? node.measured?.width ?? 0,
      height: node.height ?? node.measured?.height ?? 0,
    });
  }
  const clearances = clearancesAbove(boxes);
  MEASURED.set(nodes, { planted, clearances });
  return clearances;
}

export function clearanceAbove(
  nodes: readonly LayoutNode[],
  id: string,
  planted: PlantedPositions = null,
): number {
  return barClearances(nodes, planted).get(id) ?? Infinity;
}

interface PlantingDrag {
  members: ReadonlySet<string>;
  isCancelled: boolean;
}

let planting: { drag: object; doc: object; planted: PlantedPositions } | null = null;

/** The same map for every Frame that asks during one ⌥-drag, so reading it costs no render. */
export function plantedPositions(
  drag: PlantingDrag | null,
  doc: { nodes: Record<string, { x: number; y: number }> } | null | undefined,
): PlantedPositions {
  if (!drag || drag.isCancelled || !doc) return null;
  if (planting !== null && planting.drag === drag && planting.doc === doc) return planting.planted;
  const planted = new Map<string, { x: number; y: number }>();
  for (const id of drag.members) {
    const node = doc.nodes[id];
    if (node !== undefined) planted.set(id, { x: node.x, y: node.y });
  }
  planting = { drag, doc, planted };
  return planted;
}
