import { useCallback, useEffect, useRef } from 'react';
import { useReactFlow, useStore as useFlowStore, ViewportPortal } from '@xyflow/react';
import type { OutsideAgentPresence } from '@studio/events';
import { studio } from '../../bridge.js';
import { LAYER } from '../../overlay/layers.js';
import { prefersReducedMotion } from '../../reducedMotion.js';
import { panelCoverNow } from '../panelCover.js';
import { useCanvasStore } from '../store.js';
import { createCursorEngine, type CursorEngine } from './engine.js';
import { boxesOn, currentPageOf, followPageOf, targetOn, visibleView } from './geometry.js';
import { createAgentLine, type AgentLine } from './line.js';
import { flashShutter, noteCursorGone, noteCursorLanded, receivePresence, resetAgentCursor, useAgentCursorStore } from './store.js';
import { readView } from './viewReading.js';

const LABEL_SEAT = { left: 15, top: 17 } as const;
const TIP = { x: 3, y: 3 } as const;

function paneSize(): { width: number; height: number } {
  const rect = document.querySelector('.react-flow')?.getBoundingClientRect();
  return { width: rect?.width ?? 0, height: rect?.height ?? 0 };
}

function pageNow(): ReturnType<typeof currentPageOf> {
  const { doc, currentPageId } = useCanvasStore.getState();
  return doc === null ? undefined : currentPageOf(doc, currentPageId);
}

export function useAgentCursorPresence(): void {
  const docId = useCanvasStore((state) => state.doc?.docId);
  useEffect(() => {
    resetAgentCursor();
    if (docId === undefined) return;
    return studio().onOutsideAgentPresence((event) => {
      if (event.docId === docId) receivePresence(event.presence, event.following);
    });
  }, [docId]);
}

let engine: CursorEngine | null = null;

const SETTLE_LIMIT_MS = 2_500;

async function whenStill(made: CursorEngine): Promise<void> {
  const began = performance.now();
  while (made.isMoving() && performance.now() - began < SETTLE_LIMIT_MS) await new Promise((done) => requestAnimationFrame(() => done(undefined)));
}

function LineSeat({ say, working }: { say: string | null; working: boolean }): React.JSX.Element {
  const line = useRef<AgentLine | null>(null);
  const attach = useCallback((element: HTMLDivElement | null) => {
    if (element === null) return;
    const made = createAgentLine(element);
    line.current = made;
    return () => {
      made.dispose();
      if (line.current === made) line.current = null;
    };
  }, []);
  useEffect(() => {
    line.current?.show(say, working, prefersReducedMotion());
  }, [say, working]);
  return <div ref={attach} style={{ position: 'absolute', ...LABEL_SEAT }} />;
}

export function AgentCursor(): React.JSX.Element | null {
  const shown = useAgentCursorStore((state) => state.shown);
  const live = useAgentCursorStore((state) => state.presence);
  const zoom = useFlowStore((state) => state.transform[2]);
  const { getViewport, setViewport } = useReactFlow();

  useEffect(() => {
    const made = createCursorEngine({
      camera: getViewport,
      view: () => visibleView(panelCoverNow(), paneSize()),
      target: (nodeId) => targetOn(useCanvasStore.getState().doc, pageNow(), nodeId),
      boxes: () => boxesOn(useCanvasStore.getState().doc, pageNow()),
      reduced: prefersReducedMotion,
      now: () => performance.now(),
      frame: (step) => requestAnimationFrame(step),
      cancel: (handle) => cancelAnimationFrame(handle),
      landed: noteCursorLanded,
      gone: noteCursorGone,
      following: () => useAgentCursorStore.getState().following,
      cameraFree: () => !useCanvasStore.getState().captureCameraHeld,
      setCamera: (camera) => void setViewport(camera, { duration: 0 }),
    });
    engine = made;
    let pageTurn = 0;
    const applyPresence = (presence: OutsideAgentPresence | null, following: boolean): void => {
      const { doc, currentPageId, setCurrentPage } = useCanvasStore.getState();
      const page = followPageOf(doc, doc === null ? undefined : currentPageOf(doc, currentPageId), presence, following);
      if (page === null) {
        made.apply(presence);
        return;
      }
      made.enterFresh();
      setCurrentPage(page, 'follow');
      pageTurn += 1;
      const turn = pageTurn;
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (turn === pageTurn) made.apply(useAgentCursorStore.getState().presence);
        }),
      );
    };
    applyPresence(useAgentCursorStore.getState().presence, useAgentCursorStore.getState().following);
    const off = useAgentCursorStore.subscribe((state, before) => {
      if (state.presence !== before.presence) applyPresence(state.presence, state.following);
      if (state.following && !before.following) made.refollow();
    });
    const offView = studio().onOutsideAgentView((request) => {
      if (request.docId !== useCanvasStore.getState().doc?.docId) return;
      void (request.settle ? whenStill(made) : Promise.resolve()).then(() => {
        const { doc } = useCanvasStore.getState();
        const { presence, landedMove } = useAgentCursorStore.getState();
        studio().outsideAgentViewed(
          readView(request.requestId, { camera: getViewport(), view: visibleView(panelCoverNow(), paneSize()), doc, pageId: pageNow(), presence, landedMove, tip: made.tip() }),
        );
      });
    });
    const offGesture = studio().onOutsideAgentGesture(({ docId, gesture }) => {
      if (docId !== useCanvasStore.getState().doc?.docId) return;
      if (gesture.kind === 'trace') made.trace(gesture.nodeId, gesture.seq);
      else flashShutter(gesture.nodeId, gesture.seq);
    });
    return () => {
      off();
      offView();
      offGesture();
      made.dispose();
      if (engine === made) engine = null;
    };
  }, [getViewport, setViewport]);

  if (shown === null || shown.target === null) return null;
  return (
    <ViewportPortal>
      <div
        ref={(element) => engine?.attach(element)}
        data-testid="outside-agent-cursor"
        data-move={shown.move}
        data-parked={shown.parked ? 'true' : 'false'}
        style={{ position: 'absolute', zIndex: LAYER.canvasOverlay, left: 0, top: 0, opacity: 0, pointerEvents: 'none' }}
      >
        <div style={{ transform: `scale(${String(1 / Math.max(zoom, 0.01))})`, transformOrigin: '0 0' }}>
          <svg width="22" height="22" viewBox="0 0 24 24" style={{ display: 'block', translate: `${String(-TIP.x)}px ${String(-TIP.y)}px` }} aria-hidden>
            <path
              d="M3.36 4l6.13 17.03c.16.43.76.44.93.02l3.03-7.33a.5.5 0 0 1 .27-.27l7.33-3.03c.42-.17.41-.77-.02-.93L4 3.36A.5.5 0 0 0 3.36 4Z"
              fill="var(--color-accent)"
              stroke="white"
              strokeWidth="1.5"
              strokeLinejoin="round"
            />
          </svg>
          <LineSeat say={live === null ? null : shown.say} working={shown.working} />
        </div>
      </div>
    </ViewportPortal>
  );
}
