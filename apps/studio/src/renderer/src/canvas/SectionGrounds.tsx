import { useStore as useFlowStore, ViewportPortal } from '@xyflow/react';
import { LAYER } from '../overlay/layers.js';
import { SECTION_NODE_TYPE } from './model.js';
import { frameRingScale } from './frame/geometry.js';

/** A step up from the Canvas ground: `--color-background-surface` is 85% black, which resolves to near-black over it and reads as a hole (ONL-2661). */
export const SECTION_FILL = 'var(--color-background-gray)';

const GROUND_RADIUS = 8;

/**
 * Every Section's ground, under every object on the Canvas. It leaves the Section node holding its name and
 * its resize handles alone, which is what lets that node rank above the designs it contains (ONL-3675).
 */
export function SectionGrounds(): React.JSX.Element | null {
  const nodes = useFlowStore((state) => state.nodes);
  const zoom = useFlowStore((state) => state.transform[2]);
  const grounds = nodes
    .filter((node) => node.type === SECTION_NODE_TYPE && node.hidden !== true)
    .sort((first, second) => (first.zIndex ?? 0) - (second.zIndex ?? 0));
  if (grounds.length === 0) return null;
  const ring = frameRingScale(zoom);
  return (
    <ViewportPortal>
      {/* Under every node: React Flow ranks them from zero up, and this portal shares their stacking context. */}
      <div style={{ position: 'absolute', left: 0, top: 0, zIndex: LAYER.behind, pointerEvents: 'none' }}>
        {grounds.map((node) => (
          <div
            key={node.id}
            data-testid="canvas-section-surface"
            data-section-id={node.id}
            style={{
              position: 'absolute',
              left: node.position.x,
              top: node.position.y,
              width: node.width ?? 0,
              height: node.height ?? 0,
              borderRadius: GROUND_RADIUS,
              background: SECTION_FILL,
              boxShadow: `inset 0 0 0 ${String(ring)}px ${node.selected === true ? 'var(--color-accent)' : 'var(--color-border)'}`,
            }}
          />
        ))}
      </div>
    </ViewportPortal>
  );
}
