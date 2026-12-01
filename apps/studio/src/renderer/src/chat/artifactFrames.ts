import { isArtifactNode, type CanvasDoc, type CanvasNode } from '@studio/events';
import { canvasNodeLabeller, type Translate } from '../nodeLabel.js';
import { canvasNodeFacts, canvasNodeLabelFacts, selectedObjects } from '../canvas/selection.js';

export function createChatCanvasSelector(translate: Translate, artifactTitles: ReadonlyMap<string, string>) {
  let previousDoc: CanvasDoc | null | undefined;
  let previousIds: readonly string[] | undefined;
  let previous: { selected: ReturnType<typeof selectedObjects>; artifacts: { id: string; title: string }[]; names: string; isEmpty: boolean } | undefined;
  let key: string | undefined;
  return (state: { doc: CanvasDoc | null; selectedNodeIds: string[] }) => {
    if (previous !== undefined && state.doc === previousDoc && state.selectedNodeIds === previousIds) return previous;
    previousDoc = state.doc;
    previousIds = state.selectedNodeIds;
    const nodes = Object.values(state.doc?.nodes ?? {});
    const labelOf = canvasNodeLabeller(nodes.map(canvasNodeLabelFacts), translate, artifactTitles);
    const next = {
      selected: selectedObjects(state.selectedNodeIds, (id) => canvasNodeFacts(state.doc?.nodes[id], translate, nodes, artifactTitles, labelOf)),
      artifacts: nodes.flatMap((node) => isArtifactNode(node) ? [{ id: node.content.artifactId, title: node.content.title }] : []),
      names: artifactFrameNames(nodes, translate, artifactTitles, labelOf),
      isEmpty: nodes.length === 0,
    };
    const nextKey = JSON.stringify(next);
    if (nextKey !== key) { previous = next; key = nextKey; }
    return previous ?? next;
  };
}

/** The resolved label, not `name`, which is blank until the user renames the node (ONL-2568). */
export function artifactFrameNames(nodes: readonly CanvasNode[], translate: Translate, artifactTitles?: ReadonlyMap<string, string>, labelOf = canvasNodeLabeller(nodes.map(canvasNodeLabelFacts), translate, artifactTitles)): string {
  const labels: string[] = [];
  for (const node of nodes) {
    if (!isArtifactNode(node)) continue;
    const label = labelOf(canvasNodeLabelFacts(node));
    // An empty label names nothing, so it would make every unnamed chip an artifact.
    if (label !== '') labels.push(label);
  }
  return labels.join('\n');
}
