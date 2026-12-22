import { CHROME_GAP, chromeBarHeight, FRAME_CHROME_ABOVE, isChromeCompact, isChromeVisible } from './geometry.js';

/** A hair over the bar's own height, so it never lands on the ring the Frame above wears. */
const MARGIN = 2;

/** Screen px of clear space a bar needs above its Frame's top edge. */
export const BAR_CLEARANCE = FRAME_CHROME_ABOVE + MARGIN;

export type FrameChromeLayout =
  /** Wide enough for the controls and the page title beside the Frame's name. */
  | 'full'
  /** Narrow, but held, so the controls stay and the Frame's own name takes the line alone. */
  | 'name-with-controls'
  /** Narrower than the controls fit, with room above for the name to take a second line. */
  | 'wrapped'
  /** Narrower than the controls fit, on one line. */
  | 'compact';

/** One answer for the whole bar: asking the width twice is what let a held Frame keep the long label and break it mid-word (ONL-3650). */
export function frameChromeLayout(chrome: {
  /** Screen px. */
  frameWidth: number;
  isSelected: boolean;
  /** An element inside the Frame is picked, so the Frame is armed without being selected. */
  isFocused: boolean;
  hasName: boolean;
  /** Screen px of clear space above the Frame. */
  clearanceAbove: number;
}): FrameChromeLayout {
  if (!isChromeCompact(chrome.frameWidth)) return 'full';
  if (!isChromeCompact(chrome.frameWidth, chrome.isSelected, chrome.isFocused)) return 'name-with-controls';
  const wrapGrowth = chromeBarHeight(true) - chromeBarHeight(false);
  if (chrome.hasName && chrome.clearanceAbove >= BAR_CLEARANCE + wrapGrowth) return 'wrapped';
  return 'compact';
}

/** What the layout asks of the bar itself, derived once so the three cannot drift apart. */
export function frameChromeBar(layout: FrameChromeLayout): {
  compact: boolean;
  prefersFrameName: boolean;
  wrapsName: boolean;
} {
  return {
    compact: layout === 'compact' || layout === 'wrapped',
    prefersFrameName: layout !== 'full',
    wrapsName: layout === 'wrapped',
  };
}

export type FrameBarPhase =
  /** Drawn in the gap above the Frame, where the design puts it. */
  | 'shown'
  /** Below the Frame when a note fills the space above it. */
  | 'below'
  /** Away, because the Frame is too small on screen to carry one. */
  | 'small'
  /** Away, because it would stand over the Frame above (ONL-3413). */
  | 'clear';

/** The bar is the Frame's whole toolbar, so a Frame the user is working in keeps it over a neighbour rather than losing its controls (ONL-3413). */
export function frameBarPhase(frame: {
  /** Canvas px to the Frame above this one; `Infinity` when none is. */
  clearanceAbove: number;
  canMoveBelow?: boolean;
  zoom: number;
  isSelected: boolean;
  isHovered: boolean;
  /** An element inside the Frame is picked, so the Frame is armed without being selected. */
  isFocused: boolean;
  isEditingAddress: boolean;
  isDragging: boolean;
}): FrameBarPhase {
  // A gesture living in the bar outranks the zoom floor: a blurred address field abandons the typed URL, and the handle would go out from under the pointer (ONL-3413).
  const placement = frame.canMoveBelow ? 'below' : 'shown';
  if (frame.isEditingAddress || frame.isDragging) return placement;
  if (!isChromeVisible({ zoom: frame.zoom, isSelected: frame.isSelected, isFocused: frame.isFocused })) return 'small';
  const isHeld = frame.isSelected || frame.isHovered || frame.isFocused;
  if (isHeld || frame.clearanceAbove * frame.zoom >= BAR_CLEARANCE) return placement;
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

const COVERABLE = new Set(['frame', 'sample']);

/** Where a node is drawn, when that is not where its wrapper sits: an ⌥-drag's source stays planted while React Flow moves it (ONL-2128). */
export type PlantedPositions = ReadonlyMap<string, { x: number; y: number }> | null;

const MEASURED = new WeakMap<
  object,
  { planted: PlantedPositions; clearances: Map<string, number>; obstacles: Map<string, BarObstacles> }
>();

interface BarObstacles {
  node: BarBox;
  notes: BarBox[];
  surfaceBelow: number;
  annotationBelow: number;
}

/** One pass per layout, shared: a camera tick reuses it, and a scan per Frame per update costs O(n²) (ONL-3413). */
function barLayout(
  nodes: readonly LayoutNode[],
  planted: PlantedPositions = null,
) {
  const held = MEASURED.get(nodes);
  if (held !== undefined && held.planted === planted) return held;
  const boxes: BarBox[] = [];
  const notes: BarBox[] = [];
  const images: BarBox[] = [];
  for (const node of nodes) {
    if (node.hidden === true || node.type === undefined) continue;
    const list = node.type === 'text' ? notes : node.type === 'image' ? images : COVERABLE.has(node.type) ? boxes : null;
    if (list === null) continue;
    const at = planted?.get(node.id) ?? node.position;
    list.push({
      id: node.id,
      x: at.x,
      y: at.y,
      width: node.width ?? node.measured?.width ?? 0,
      height: node.height ?? node.measured?.height ?? 0,
    });
  }
  const clearances = clearancesAbove(boxes);
  const obstacles = new Map<string, BarObstacles>();
  if (notes.length > 0) {
    const annotations = [...notes, ...images];
    for (const box of boxes) {
      const overlapsColumn = (other: BarBox) => other.x < box.x + box.width && other.x + other.width > box.x;
      const nearby = notes.filter(overlapsColumn);
      if (nearby.length === 0) continue;
      const bottom = box.y + box.height;
      function clearanceBelow(items: BarBox[]): number {
        let clearance = Infinity;
        for (const other of items) {
          if (other !== box && other.y + other.height > bottom && overlapsColumn(other)) {
            clearance = Math.min(clearance, other.y - bottom);
          }
        }
        return clearance;
      }
      obstacles.set(box.id, { node: box, notes: nearby, surfaceBelow: clearanceBelow(boxes), annotationBelow: clearanceBelow(annotations) });
    }
  }
  const layout = { planted, clearances, obstacles };
  MEASURED.set(nodes, layout);
  return layout;
}

export function barClearances(nodes: readonly LayoutNode[], planted: PlantedPositions = null) {
  return barLayout(nodes, planted).clearances;
}

export function barFitsBelowNote(
  nodes: readonly LayoutNode[], id: string, planted: PlantedPositions, zoom: number, barAbove: number, gap: number,
): boolean {
  const layout = barLayout(nodes, planted).obstacles.get(id);
  if (layout === undefined) return false;
  const { node, notes, surfaceBelow, annotationBelow } = layout;
  const aboveTop = node.y - barAbove / zoom;
  const aboveBottom = node.y - gap / zoom;
  if (!notes.some((note) => note.y < aboveBottom && note.y + note.height > aboveTop)) return false;
  return annotationBelow * zoom >= barAbove &&
    surfaceBelow * zoom >= barAbove + chromeBarHeight(true) + CHROME_GAP;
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
