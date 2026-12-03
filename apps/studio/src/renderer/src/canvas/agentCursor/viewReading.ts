import { nodesOnPage, type CanvasDoc, type CanvasPageId, type OutsideAgentPresence, type OutsideAgentViewAnswer } from '@studio/events';
import { outerBoxOf } from './geometry.js';
import { toCanvas, type Camera, type Point, type View } from './motion.js';

export interface ViewFacts {
  camera: Camera;
  view: View;
  doc: CanvasDoc | null;
  pageId: CanvasPageId | undefined;
  presence: OutsideAgentPresence | null;
  landedMove: number | null;
  tip: Point | null;
}

export function readView(requestId: number, facts: ViewFacts): OutsideAgentViewAnswer {
  const { camera, view } = facts;
  const topLeft = toCanvas(camera, { x: view.left, y: 0 });
  const bottomRight = toCanvas(camera, { x: view.left + view.width, y: view.height });
  const visible = { x: topLeft.x, y: topLeft.y, width: bottomRight.x - topLeft.x, height: bottomRight.y - topLeft.y };
  const inView: OutsideAgentViewAnswer['inView'] = [];
  if (facts.doc !== null && facts.pageId !== undefined) {
    for (const node of nodesOnPage(facts.doc, facts.pageId)) {
      const box = outerBoxOf(node);
      const right = box.x + box.width;
      const bottom = box.y + box.height;
      if (right <= topLeft.x || box.x >= bottomRight.x || bottom <= topLeft.y || box.y >= bottomRight.y) continue;
      inView.push({ id: node.id, whole: box.x >= topLeft.x && right <= bottomRight.x && box.y >= topLeft.y && bottom <= bottomRight.y });
    }
  }
  const presence = facts.presence;
  const tip = facts.tip;
  const cursor =
    presence === null
      ? null
      : {
          nodeId: presence.target?.nodeId ?? null,
          arrived: facts.landedMove === presence.move,
          onScreen: tip !== null && tip.x >= view.left && tip.x <= view.left + view.width && tip.y >= 0 && tip.y <= view.height,
        };
  return { requestId, pageId: facts.pageId ?? null, zoom: camera.zoom, visible, inView, cursor };
}
