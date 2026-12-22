import { useStore as useFlowStore, ViewportPortal, type Node } from '@xyflow/react';
import { shallow } from 'zustand/shallow';
import { LAYER } from '../overlay/layers.js';
import { SECTION_NODE_TYPE } from './model.js';
import { frameRingScale } from './frame/geometry.js';

/** A step up from the Canvas ground: `--color-background-surface` is 85% black, which resolves to near-black over it and reads as a hole (ONL-2661). */
export const SECTION_FILL = 'var(--color-background-gray)';

const GROUND_RADIUS = 8;

const GROUNDS = new WeakMap<object, Node[]>();

/** One pass per node list, shared: every camera tick and drag frame reads this selector, and the scan is over every object (ONL-3675). */
function sectionGrounds(nodes: Node[]): Node[] {
  const held = GROUNDS.get(nodes);
  if (held !== undefined) return held;
  const grounds = nodes
    .filter((node) => node.type === SECTION_NODE_TYPE && node.hidden !== true)
    .sort((first, second) => (first.zIndex ?? 0) - (second.zIndex ?? 0));
  GROUNDS.set(nodes, grounds);
  return grounds;
}

/** Every Section's ground, under every object: the node is left holding the name and handles, which rank over them (ONL-3675). */
export function SectionGrounds(): React.JSX.Element | null {
  const grounds = useFlowStore((state) => sectionGrounds(state.nodes), shallow);
  const zoom = useFlowStore((state) => state.transform[2]);
  if (grounds.length === 0) return null;
  const ring = frameRingScale(zoom);
  return (
    <ViewportPortal>
      {/* Under every node: React Flow ranks them from zero up, and this portal shares their stacking context. */}
      <div aria-hidden="true" style={{ position: 'absolute', left: 0, top: 0, zIndex: LAYER.behind, pointerEvents: 'none' }}>
        {grounds.map((node) => (
          <div
            key={node.id}
            data-testid="canvas-section-surface"
            /* The agent cursor holds a Section by this hook as well as by its node, which no longer carries the ground (ONL-3675). */
            data-section-ground={node.id}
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
