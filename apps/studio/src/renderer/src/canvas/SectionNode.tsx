import { useMemo, useState } from 'react';
import { useStore as useFlowStore, type NodeProps } from '@xyflow/react';
import { t } from '@studio/i18n';
import { RenameField } from '../sidebar/RenameField.jsx';
import { usePendingName } from '../RenameField.js';
import { DESIGN_LEADING_12 } from '../panels/rowGeometry.js';
import { NodeResizeHandles } from './NodeResizeHandles.jsx';
import { CanvasNodeMenu } from './menu/CanvasNodeMenu.jsx';
import { canvasNodeLabelText } from '../nodeLabel.js';
import type { SectionFlowNode } from './model.js';
import { frameRingScale } from './frame/geometry.js';
import { plantedPositions } from './frame/bar.js';
import { SECTION_TITLE_GAP, sectionDesignInsets, sectionTitleLift } from './sectionTitle.js';
import { isLoneSelectedNode, useCanvasStore } from './store.js';
import './canvas.css';

/** A step up from the Canvas ground: `--color-background-surface` is 85% black, which resolves to near-black over it and reads as a hole (ONL-2661). */
export const SECTION_FILL = 'var(--color-background-gray)';

function SectionSurface({ name, isSelected, zoom = 1 }: {
  name: string;
  isSelected: boolean;
  zoom?: number;
}): React.JSX.Element {
  return <div data-testid="canvas-section-surface" style={{
    position: 'absolute', inset: 0, borderRadius: 8,
    background: SECTION_FILL,
    boxShadow: `inset 0 0 0 ${String(frameRingScale(zoom))}px ${isSelected ? 'var(--color-accent)' : 'var(--color-border)'}`,
    pointerEvents: 'none',
  }} aria-label={name} />;
}

export function SectionNode({ id, data, selected }: NodeProps<SectionFlowNode>): React.JSX.Element {
  const zoom = useFlowStore((state) => state.transform[2]);
  const nodes = useFlowStore((state) => state.nodes);
  const planted = useCanvasStore((state) => plantedPositions(state.duplicateDrag, state.doc));
  const hoveredId = useCanvasStore((state) => state.hoveredNodeId);
  const settledDuringMove = useCanvasStore((state) => {
    const held = state.gesture[id];
    return held?.x !== undefined && !held.isSettling ? state.doc : null;
  });
  const designInsets = useMemo(() => sectionDesignInsets(nodes, id, planted, hoveredId, settledDuringMove), [nodes, id, planted, hoveredId, settledDuringMove]);
  const scale = frameRingScale(zoom);
  const titleLift = sectionTitleLift(designInsets, zoom) * scale;
  const isArmed = useCanvasStore((state) => isLoneSelectedNode(state, id));
  const drawnWidth = useCanvasStore((state) => state.gesture[id]?.width ?? state.doc?.nodes[id]?.width);
  const drawnHeight = useCanvasStore((state) => state.gesture[id]?.height ?? state.doc?.nodes[id]?.height);
  const [isRenaming, setIsRenaming] = useState(false);
  const [shownName, setPendingName] = usePendingName(data.name);
  const name = canvasNodeLabelText({ kind: 'section', name: shownName.trim() }, t);
  return (
    <CanvasNodeMenu nodeId={id} readZoom={() => zoom}>
      <div data-testid="canvas-section" style={{ position: 'relative', width: drawnWidth, height: drawnHeight, pointerEvents: 'none' }}>
        <SectionSurface name={name} isSelected={selected} zoom={zoom} />
        <div className="canvas-section-title" style={{
          position: 'absolute', bottom: `calc(100% + ${String(titleLift)}px)`, left: 0,
          transform: `scale(${String(scale)})`, transformOrigin: 'bottom left',
          width: `calc(100% / ${String(scale)})`, paddingBottom: SECTION_TITLE_GAP, pointerEvents: 'auto', cursor: 'grab',
          color: selected ? 'var(--color-accent)' : 'var(--color-text-secondary)',
          fontSize: 'var(--font-size-sm)', fontWeight: 500, lineHeight: DESIGN_LEADING_12,
        }}>
          {isRenaming ? <div className="nodrag nopan" style={{ display: 'flex' }}>
            <RenameField name={shownName} label={t('canvas.section.rename')} testId="canvas-section-rename" emptyName="cancels"
              onCommit={(value) => { setPendingName(value); useCanvasStore.getState().renameFrame(id, value); setIsRenaming(false); }}
              onCancel={() => setIsRenaming(false)} />
          </div> : <button type="button" className="canvas-section-name" data-testid="canvas-section-name"
            onDoubleClick={() => setIsRenaming(true)}
            onKeyDown={(event) => { if (event.key === 'Enter') { event.stopPropagation(); setIsRenaming(true); } }}
            style={{ display: 'block', border: 0, padding: 0, margin: 0, background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'grab', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {name}
          </button>}
        </div>
        {isArmed && <div style={{ pointerEvents: 'auto' }}><NodeResizeHandles id={id} testId="canvas-section-resize-handle"
          scale={frameRingScale(zoom)} bounds={{ minWidth: 160, minHeight: 120, maxWidth: 32768, maxHeight: 32768 }} /></div>}
      </div>
    </CanvasNodeMenu>
  );
}
