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
import { SECTION_TITLE_GAP, isSectionNameOverhanging, sectionDesignInsets, sectionNameWidth, sectionTitleLift } from './sectionTitle.js';
import { SECTION_FILL } from './SectionGrounds.jsx';
import { isLoneSelectedNode, useCanvasStore } from './store.js';
import './canvas.css';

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
  const overhangs = isSectionNameOverhanging(drawnWidth ?? 0, zoom);
  const name = canvasNodeLabelText({ kind: 'section', name: shownName.trim() }, t);
  return (
    <CanvasNodeMenu nodeId={id} readZoom={() => zoom}>
      <div data-testid="canvas-section" style={{ position: 'relative', width: drawnWidth, height: drawnHeight, pointerEvents: 'none' }}>
        {/* The band holds the line's width and never takes a press: raised over the designs, an empty strip would swallow theirs (ONL-3675). */}
        <div className="canvas-section-title" style={{
          position: 'absolute', bottom: `calc(100% + ${String(titleLift)}px)`, left: 0,
          transform: `scale(${String(scale)})`, transformOrigin: 'bottom left',
          width: sectionNameWidth(drawnWidth ?? 0, zoom), paddingBottom: SECTION_TITLE_GAP, pointerEvents: 'none',
          color: selected ? 'var(--color-accent)' : 'var(--color-text-secondary)',
          fontSize: 'var(--font-size-sm)', fontWeight: 500, lineHeight: DESIGN_LEADING_12,
        }}>
          {isRenaming ? <div className="nodrag nopan" style={{ display: 'flex', pointerEvents: 'auto' }}>
            <RenameField name={shownName} label={t('canvas.section.rename')} testId="canvas-section-rename" emptyName="cancels"
              onCommit={(value) => { setPendingName(value); useCanvasStore.getState().renameFrame(id, value); setIsRenaming(false); }}
              onCancel={() => setIsRenaming(false)} />
          </div> : <button type="button" className="canvas-section-name" data-testid="canvas-section-name"
            onDoubleClick={() => setIsRenaming(true)}
            onKeyDown={(event) => { if (event.key === 'Enter') { event.stopPropagation(); setIsRenaming(true); } }}
            style={{ display: 'inline-block', border: 0, padding: 0, margin: 0, color: 'inherit', font: 'inherit', cursor: 'grab', pointerEvents: 'auto', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              /* The plate reaches past the Section's own edge with the line, so the name reads over the designs it then crosses; the spread pads it without moving the text (ONL-3675). */
              background: overhangs ? SECTION_FILL : 'transparent',
              boxShadow: overhangs ? `0 0 0 3px ${SECTION_FILL}` : undefined,
              borderRadius: overhangs ? 2 : undefined }}>
            {name}
          </button>}
        </div>
        {isArmed && <div style={{ pointerEvents: 'auto' }}><NodeResizeHandles id={id} testId="canvas-section-resize-handle"
          scale={frameRingScale(zoom)} bounds={{ minWidth: 160, minHeight: 120, maxWidth: 32768, maxHeight: 32768 }} /></div>}
      </div>
    </CanvasNodeMenu>
  );
}
