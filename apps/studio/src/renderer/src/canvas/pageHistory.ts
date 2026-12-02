import type { CanvasPageId } from '@studio/events';
import { studio } from '../bridge.js';
import { useCanvasStore } from './store.js';

export function connectPageHistory(): () => void {
  let last = useCanvasStore.getState().currentPageId;
  let pages = useCanvasStore.getState().doc?.pages;
  let docId = useCanvasStore.getState().doc?.docId;
  if (last !== null) studio().navPageVisited(last);
  const offStore = useCanvasStore.subscribe((state) => {
    const next = state.doc?.pages;
    if (next !== pages) {
      const sameDoc = state.doc?.docId === docId;
      const gone = !sameDoc || pages === undefined || next === undefined ? [] : Object.keys(pages).filter((id) => next[id as CanvasPageId] === undefined);
      pages = next;
      docId = state.doc?.docId;
      if (gone.length > 0) studio().navPagesGone(gone);
    }
    if (state.currentPageId === last) return;
    last = state.currentPageId;
    if (last !== null) studio().navPageVisited(last);
  });
  const offGo = studio().onNavGoToPage(({ pageId }) => {
    useCanvasStore.getState().setCurrentPage(pageId as CanvasPageId, 'history');
  });
  return () => {
    offStore();
    offGo();
  };
}
