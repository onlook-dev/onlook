import { canvasPages, nodesOnPage, resolveNodePageId, type CanvasDoc, type CanvasNode, type CanvasPageId, type OutsideAgentPresence } from '@studio/events';
import { FRAME_CHROME_ABOVE } from '../frame/geometry.js';
import type { PanelCover } from '../panelCover.js';
import type { Box, View } from './motion.js';
import type { Target } from './engine.js';

export function currentPageOf(doc: CanvasDoc, currentPageId: CanvasPageId | null): CanvasPageId | undefined {
  if (currentPageId !== null && doc.pages[currentPageId] !== undefined) return currentPageId;
  return canvasPages(doc)[0]?.id;
}

const isPage = (node: CanvasNode): boolean => node.kind === 'browser' || node.kind === 'artifact';

export function outerBoxOf(node: CanvasNode): Box {
  const above = node.kind === 'browser' ? FRAME_CHROME_ABOVE : 0;
  return { x: node.x, y: node.y - above, width: node.width, height: node.height + above };
}

export function targetOn(doc: CanvasDoc | null, pageId: CanvasPageId | undefined, nodeId: string): Target | null {
  const node = doc?.nodes[nodeId];
  if (doc === null || node === undefined || pageId === undefined || nodesOnPage(doc, pageId).every((onPage) => onPage.id !== nodeId)) return null;
  return { box: { x: node.x, y: node.y, width: node.width, height: node.height }, outer: outerBoxOf(node), isPage: isPage(node) };
}

/** Where a capture's flash shows: on the captured object, only while its page is the one shown. */
export function shutterBoxOn(doc: CanvasDoc | null, pageId: CanvasPageId | undefined, nodeId: string): Box | null {
  const node = doc?.nodes[nodeId];
  if (doc === null || node === undefined || resolveNodePageId(doc, node) !== pageId) return null;
  return outerBoxOf(node);
}

export function boxesOn(doc: CanvasDoc | null, pageId: CanvasPageId | undefined): Box[] {
  if (doc === null || pageId === undefined) return [];
  return nodesOnPage(doc, pageId).flatMap((node) => (node.kind === 'section' ? [] : [outerBoxOf(node)]));
}

export function visibleView(cover: PanelCover, pane: { width: number; height: number }): View {
  const left = Math.min(cover.start, pane.width);
  return { left, width: Math.max(1, pane.width - left - cover.end), height: Math.max(1, pane.height) };
}

/** The page a following person should be on to see the cursor's new object, or null to stay. */
export function followPageOf(doc: CanvasDoc | null, currentPageId: CanvasPageId | undefined, presence: OutsideAgentPresence | null, following: boolean): CanvasPageId | null {
  const target = presence?.target ?? null;
  const node = target === null ? undefined : doc?.nodes[target.nodeId];
  if (!following || doc === null || node === undefined || presence?.parked === true) return null;
  const pageId = resolveNodePageId(doc, node);
  return pageId === currentPageId ? null : pageId;
}
