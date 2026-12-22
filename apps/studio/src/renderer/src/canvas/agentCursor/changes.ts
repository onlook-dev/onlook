import { resolveNodePageId, type CanvasDoc } from '@studio/events';
import { outerBoxOf } from './geometry.js';
import type { Box, Point } from './motion.js';

/** An object as the person sees it: its position, and its box with any chrome around it. */
export interface Shown {
  at: Point;
  outer: Box;
}

/** Every page's objects as the person sees them, by page. */
export function shownByPage(doc: CanvasDoc | null): Map<string, Map<string, Shown>> {
  const pages = new Map<string, Map<string, Shown>>();
  if (doc === null) return pages;
  for (const node of Object.values(doc.nodes)) {
    const pageId = resolveNodePageId(doc, node);
    const page = pages.get(pageId) ?? new Map<string, Shown>();
    pages.set(pageId, page);
    page.set(node.id, { at: { x: node.x, y: node.y }, outer: outerBoxOf(node) });
  }
  return pages;
}

export interface ShownChange {
  /** `back` is the translate that puts the object where it was. */
  moved: { id: string; back: Point; from: Box; to: Box }[];
  gone: { id: string; outer: Box }[];
  added: { id: string; outer: Box }[];
}

export function diffShown(before: ReadonlyMap<string, Shown>, after: ReadonlyMap<string, Shown>): ShownChange {
  const change: ShownChange = { moved: [], gone: [], added: [] };
  for (const [id, was] of before) {
    const now = after.get(id);
    if (now === undefined) change.gone.push({ id, outer: was.outer });
    else if (now.at.x !== was.at.x || now.at.y !== was.at.y) change.moved.push({ id, back: { x: was.at.x - now.at.x, y: was.at.y - now.at.y }, from: was.outer, to: now.outer });
  }
  for (const [id, now] of after) if (!before.has(id)) change.added.push({ id, outer: now.outer });
  return change;
}

export interface Hold {
  translate?: Point;
  opacity?: number;
}

const attribute = (id: string): string => id.replace(/["\\]/g, (c) => `\\${c}`);

/** One rule per held object. React Flow owns each node's inline transform, so a hold is a style sheet, and `translate` composes with it. */
export function holdSheet(holds: ReadonlyMap<string, Hold>): string {
  const rules: string[] = [];
  for (const [id, hold] of holds) {
    const parts = [
      ...(hold.translate === undefined ? [] : [`translate: ${String(hold.translate.x)}px ${String(hold.translate.y)}px !important;`]),
      ...(hold.opacity === undefined ? [] : [`opacity: ${String(hold.opacity)} !important;`]),
    ];
    /* A Section's ground is painted outside its node, so holding the node alone would move the name and leave the ground behind (ONL-3675). */
    if (parts.length > 0) rules.push(`.react-flow__node[data-id="${attribute(id)}"], [data-section-ground="${attribute(id)}"] { ${parts.join(' ')} }`);
  }
  return rules.join('\n');
}

/** Where a hand takes hold of an object to drag it: a Frame by its title bar, anything else near its top-left. */
export function grabOffset(outer: Box, chromeAbove: number): Point {
  return { x: Math.min(56, outer.width / 4), y: chromeAbove > 0 ? chromeAbove / 2 : Math.min(16, outer.height / 4) };
}
