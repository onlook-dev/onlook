import { useEffect, useRef } from 'react';
import { useReactFlow } from '@xyflow/react';
import { outsideAgentDisplayName } from '@studio/events';
import { t } from '@studio/i18n';
import { studio } from '../../bridge.js';
import { usePanelsStore } from '../../panels/store.js';
import { prefersReducedMotion } from '../../reducedMotion.js';
import { panelCover } from '../panelCover.js';
import { isRailHidden, useCanvasStore } from '../store.js';
import { createEmoteLayer } from './emoteLayer.js';

/** React Flow's own layer for what floats over the canvas, under the panels laid over it. */
const OVER_CANVAS_Z = 5;

const LAYER_STYLE: React.CSSProperties = { position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none', zIndex: OVER_CANVAS_Z };

function coverNow(): { start: number; end: number } {
  const canvas = useCanvasStore.getState();
  const panels = usePanelsStore.getState();
  return panelCover({
    view: canvas.leftPanelView,
    sidebar: panels.sidebar,
    code: panels.code,
    chat: panels.end,
    hidden: { left: isRailHidden(canvas, 'left'), right: isRailHidden(canvas, 'right') },
  });
}

/** Bursts of emoji an outside agent sends about its work, drawn over the Frames. */
export function AgentEmotes(): React.JSX.Element {
  const ref = useRef<HTMLCanvasElement>(null);
  const { getViewport, getInternalNode } = useReactFlow();

  useEffect(() => {
    const canvas = ref.current;
    if (canvas === null) return;
    const layer = createEmoteLayer(canvas, {
      camera: getViewport,
      span: () => {
        const cover = coverNow();
        return { left: cover.start, right: canvas.clientWidth - cover.end, top: 0, bottom: canvas.clientHeight };
      },
      frameBox: (id) => {
        const node = getInternalNode(id);
        if (node === undefined) return null;
        const { x, y } = node.internals.positionAbsolute;
        return { x, y, width: node.measured.width ?? node.width ?? 0, height: node.measured.height ?? node.height ?? 0 };
      },
    });
    const off = studio().onAgentEmote((event) => {
      if (event.docId !== useCanvasStore.getState().doc?.docId) return;
      studio().agentEmoteShown({ docId: event.docId, seq: event.seq });
      layer.play({
        feeling: event.feeling,
        name: outsideAgentDisplayName(event.from) ?? t('canvas.agentEmote.yourAgent'),
        frameId: event.frameId,
        isReduced: prefersReducedMotion(),
      });
    });
    return () => {
      off();
      layer.dispose();
    };
  }, [getViewport, getInternalNode]);

  return <canvas ref={ref} data-testid="agent-emotes" aria-hidden style={LAYER_STYLE} />;
}
