import { useCallback, useLayoutEffect, useState } from 'react';
import { useNodesInitialized, useStore, type Node } from '@xyflow/react';
import type { CanvasDocId } from '@studio/events';
import { studio } from '../bridge.js';

export function CanvasReady({ docId, nodes }: { docId: CanvasDocId | null; nodes: Node[] }): React.JSX.Element | null {
  const [phase, setPhase] = useState<'waiting' | 'reported'>('waiting');
  useLayoutEffect(() => { studio().uiInteractive('loading'); }, []);
  const reportReady = useCallback(() => {
    setPhase('reported');
    studio().uiInteractive('ready');
  }, []);

  if (docId === null || phase === 'reported') return null;
  return <CanvasNodeReadiness nodes={nodes} onReady={reportReady} />;
}

function CanvasNodeReadiness({ nodes, onReady }: {
  nodes: Node[];
  onReady: () => void;
}): null {
  const nodesInitialized = useNodesInitialized();
  const hasCurrentNodes = useStore((state) => state.nodes === nodes);

  useLayoutEffect(() => {
    if (!hasCurrentNodes || (nodes.length !== 0 && !nodesInitialized)) return;
    let frameId: number | null = requestAnimationFrame(() => {
      if (frameId === null) return;
      frameId = null;
      onReady();
    });
    return () => {
      if (frameId !== null) cancelAnimationFrame(frameId);
      frameId = null;
    };
  }, [nodes, hasCurrentNodes, nodesInitialized, onReady]);

  return null;
}
