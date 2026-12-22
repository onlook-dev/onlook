import { isInsideSection, type CanvasDoc, type SectionBox } from '@studio/events';
import type { PlantedPositions } from './frame/bar.js';
import { ARTIFACT_LABEL_ABOVE, CHROME_GAP, CHROME_MIN_ZOOM, CHROME_WRAP_HEIGHT } from './frame/geometry.js';

export const SECTION_TITLE_GAP = 6;
const DESIGN_LABEL_CLEARANCE = 2;

/** Screen px: about eighteen characters, so a Section zoomed down to a tile still says which one it is (ONL-3675). */
const NAME_MIN_WIDTH = 120;

interface LayoutNode {
  id: string;
  type?: string;
  hidden?: boolean;
  selected?: boolean;
  position: { x: number; y: number };
  width?: number;
  height?: number;
}

const emptyInsets = () => ({ frame: Infinity, sample: Infinity });

export function sectionDesignInsets(
  nodes: readonly LayoutNode[], id: string, planted: PlantedPositions, hoveredId?: string | null, settled?: CanvasDoc | null,
) {
  const box = (node: LayoutNode): SectionBox => {
    const at = settled?.nodes[node.id] ?? planted?.get(node.id) ?? node.position;
    return { id: node.id, isSection: node.type === 'section', x: at.x, y: at.y, width: node.width ?? 0, height: node.height ?? 0 };
  };
  const section = nodes.find((node) => node.id === id);
  const insets = { all: emptyInsets(), held: emptyInsets() };
  if (section === undefined) return insets;
  const bounds = box(section);
  const nested = nodes.filter((node) => !node.hidden && node.type === 'section').map(box)
    .filter((child) => isInsideSection(child, bounds));
  for (const node of nodes) {
    if (node.hidden || (node.type !== 'frame' && node.type !== 'sample')) continue;
    const design = box(node);
    if (isInsideSection(design, bounds)) {
      const top = nested.reduce((top, child) => isInsideSection(design, child) ? Math.max(top, child.y) : top, bounds.y);
      const inset = design.y - top;
      insets.all[node.type] = Math.min(insets.all[node.type], inset);
      if (node.selected || (node.type === 'sample' && node.id === hoveredId)) {
        insets.held[node.type] = Math.min(insets.held[node.type], inset);
      }
    }
  }
  return insets;
}

/** The name's line, in screen px, which the counter-scaled band carries as its own width. */
export function sectionNameWidth(sectionWidth: number, zoom: number): number {
  return Math.max(NAME_MIN_WIDTH, sectionWidth * zoom);
}

/** Whether the floor holds the line wider than the Section is on screen, so the name reads over whatever sits beside it (ONL-3675). */
export function isSectionNameOverhanging(sectionWidth: number, zoom: number): boolean {
  return sectionWidth * zoom < NAME_MIN_WIDTH;
}

/** Reserve the tallest bar so wrapping a name cannot move the title. */
export function sectionTitleLift(insets: ReturnType<typeof sectionDesignInsets>, zoom: number): number {
  const { frame, sample } = zoom >= CHROME_MIN_ZOOM ? insets.all : insets.held;
  return Math.max(
    0,
    CHROME_WRAP_HEIGHT + CHROME_GAP + DESIGN_LABEL_CLEARANCE - SECTION_TITLE_GAP - frame * zoom,
    ARTIFACT_LABEL_ABOVE + DESIGN_LABEL_CLEARANCE - SECTION_TITLE_GAP - sample * zoom,
  );
}
