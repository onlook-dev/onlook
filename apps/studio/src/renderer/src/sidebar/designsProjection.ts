import type { CanvasDoc } from '@studio/events';
import { shallow } from 'zustand/shallow';

import { designRowFacts, type DesignRowFacts } from './designRow.js';
import { designTreeRows, isReorderableRow } from './designTree.js';

interface ProjectionInput {
  nodes: Parameters<typeof designTreeRows>[0];
  doc: Pick<CanvasDoc, 'nodes'> | null;
  closedSectionIds: readonly string[];
}

export interface DesignListRow {
  id: string;
  facts: DesignRowFacts;
  depth: number;
  hasChildren: boolean;
  isOpen: boolean;
  isSelected: boolean;
  isWorking: boolean;
  dropIndex: number;
}

interface DesignsProjection {
  rows: DesignListRow[];
  stack: { id: string; order: number }[];
  reservesCaret: boolean;
  selectedId: string | null;
}

function sameRowFields(first: ProjectionInput['nodes'][number], second: ProjectionInput['nodes'][number]): boolean {
  if (first === second) return true;
  if (
    first.id !== second.id || first.type !== second.type ||
    (first.zIndex ?? 0) !== (second.zIndex ?? 0) ||
    (first.selected === true) !== (second.selected === true) ||
    (first.data.working === true) !== (second.data.working === true) ||
    first.data.name !== second.data.name
  ) return false;
  switch (first.type) {
    case 'frame':
      return second.type === 'frame' && first.data.currentUrl === second.data.currentUrl;
    case 'text':
      return second.type === 'text' && first.data.text === second.data.text;
    case 'artifact':
      return second.type === 'artifact' && first.data.title === second.data.title && first.data.artifactId === second.data.artifactId;
    case 'image':
    case 'section':
      return true;
  }
}

export function createDesignsProjectionSelector(): (state: ProjectionInput) => DesignsProjection {
  let previous: DesignsProjection | undefined;
  let previousNodes: ProjectionInput['nodes'] | undefined;
  let previousDocNodes: CanvasDoc['nodes'] | undefined;
  let previousClosed: ProjectionInput['closedSectionIds'] | undefined;

  return ({ nodes, doc, closedSectionIds }) => {
    if (previous !== undefined && nodes === previousNodes && doc?.nodes === previousDocNodes && closedSectionIds === previousClosed) {
      return previous;
    }
    const hasSections = nodes.some((node) => node.type === 'section');
    if (
      previous !== undefined && previousNodes !== undefined && nodes.length === previousNodes.length &&
      (!hasSections || shallow(previousClosed, closedSectionIds)) &&
      nodes.every((node, index) => {
        const before = previousNodes?.[index];
        return before !== undefined && sameRowFields(node, before) &&
          (doc?.nodes[node.id]?.order ?? 0) === (previousDocNodes?.[node.id]?.order ?? 0) &&
          (!hasSections || (
            node.position.x === before.position.x && node.position.y === before.position.y &&
            (node.width ?? 0) === (before.width ?? 0) && (node.height ?? 0) === (before.height ?? 0)
          ));
      })
    ) {
      previousNodes = nodes;
      previousDocNodes = doc?.nodes;
      previousClosed = closedSectionIds;
      return previous;
    }
    const closed = new Set(closedSectionIds);
    const frontFirst = [...nodes].sort((first, second) => (second.zIndex ?? 0) - (first.zIndex ?? 0));
    const tree = designTreeRows(frontFirst, closed);
    const previousRows = new Map(previous?.rows.map((row) => [row.id, row]));
    const stack: DesignsProjection['stack'] = [];
    const rows = tree.map((row) => {
      const { node, depth, hasChildren } = row;
      const before = previousRows.get(node.id);
      const facts = designRowFacts(node);
      const dropIndex = isReorderableRow(row) ? stack.length : -1;
      if (dropIndex !== -1) stack.push({ id: node.id, order: doc?.nodes[node.id]?.order ?? 0 });
      const projected: DesignListRow = {
        id: node.id,
        facts: before !== undefined && shallow(before.facts, facts) ? before.facts : facts,
        depth,
        hasChildren,
        isOpen: node.type !== 'section' || !closed.has(node.id),
        isSelected: node.selected === true,
        isWorking: node.data.working === true,
        dropIndex,
      };
      return before !== undefined && shallow(before, projected) ? before : projected;
    });
    const next: DesignsProjection = {
      rows: previous !== undefined && shallow(previous.rows, rows) ? previous.rows : rows,
      stack: previous !== undefined && previous.stack.length === stack.length && stack.every((entry, index) => shallow(entry, previous?.stack[index])) ? previous.stack : stack,
      reservesCaret: rows.some((row) => row.hasChildren),
      selectedId: nodes.find((node) => node.selected === true)?.id ?? null,
    };
    previousNodes = nodes;
    previousDocNodes = doc?.nodes;
    previousClosed = closedSectionIds;
    previous = previous !== undefined && shallow(previous, next) ? previous : next;
    return previous;
  };
}
