import { isInsideSection, type SectionBox } from '@studio/events';
import type { PlantedPositions } from './frame/bar.js';
import { ARTIFACT_LABEL_ABOVE, CHROME_GAP, CHROME_WRAP_HEIGHT } from './frame/geometry.js';

export const SECTION_TITLE_GAP = 6;
const DESIGN_LABEL_CLEARANCE = 2;

interface LayoutNode {
  id: string;
  type?: string;
  hidden?: boolean;
  position: { x: number; y: number };
  width?: number;
  height?: number;
}

export function sectionDesignInsets(nodes: readonly LayoutNode[], id: string, planted: PlantedPositions) {
  const box = (node: LayoutNode): SectionBox => ({
    id: node.id,
    isSection: node.type === 'section',
    ...(planted?.get(node.id) ?? node.position),
    width: node.width ?? 0,
    height: node.height ?? 0,
  });
  const section = nodes.find((node) => node.id === id);
  const insets = { frame: Infinity, artifact: Infinity };
  if (section === undefined) return insets;
  const bounds = box(section);
  for (const node of nodes) {
    if (node.hidden || (node.type !== 'frame' && node.type !== 'artifact')) continue;
    const design = box(node);
    if (isInsideSection(design, bounds)) {
      insets[node.type] = Math.min(insets[node.type], design.y - bounds.y);
    }
  }
  return insets;
}

/** Reserve the tallest chrome so selecting, hovering or wrapping a name never moves its Section title. */
export function sectionTitleLift(insets: { frame: number; artifact: number }, zoom: number): number {
  return Math.max(
    0,
    CHROME_WRAP_HEIGHT + CHROME_GAP + DESIGN_LABEL_CLEARANCE - SECTION_TITLE_GAP - insets.frame * zoom,
    ARTIFACT_LABEL_ABOVE + DESIGN_LABEL_CLEARANCE - SECTION_TITLE_GAP - insets.artifact * zoom,
  );
}
