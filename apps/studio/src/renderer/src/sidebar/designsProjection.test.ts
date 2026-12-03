import { describe, expect, it, spyOn } from 'bun:test';
import { createStore } from 'zustand/vanilla';
import { NO_FRAME_QUOTES, type CanvasDoc, type CanvasNode, type CanvasOp } from '@studio/events';

import { applyEntryToMirror, composeCanvasNodes, defaultOverlay, type CompositionInput } from '../canvas/readModel.js';
import * as designRows from './designRow.js';
import * as designTree from './designTree.js';
import { createDesignsProjectionSelector } from './designsProjection.js';

type NewCanvasNode = CanvasNode & { provenance?: never };

const frame = (id: string, order = 0): Extract<NewCanvasNode, { kind: 'browser' }> => ({
  id, kind: 'browser', pageId: 'page', name: id, order,
  x: 100, y: 100, width: 100, height: 100,
  content: { homeUrl: 'http://localhost:3000/' },
});

const section = (id: string, width = 800): Extract<NewCanvasNode, { kind: 'section' }> => ({
  id, kind: 'section', pageId: 'page', name: id, order: 0,
  x: 0, y: 0, width, height: 800, content: {},
});

function apply(doc: CanvasDoc, op: CanvasOp): CanvasDoc {
  const result = applyEntryToMirror(doc, {
    revision: doc.revision + 1, author: 'user', at: '2026-12-02T12:00:00.000Z',
    op, prior: { kind: 'none' },
  });
  if (result.kind !== 'applied') throw new Error('Canvas operation was not applied');
  return result.doc;
}

function fixture(objects: NewCanvasNode[]) {
  let doc: CanvasDoc = {
    schemaVersion: 1, docId: 'designs', revision: 0,
    pages: { page: { id: 'page', name: 'Page', order: 0 }, other: { id: 'other', name: 'Other', order: 1 } },
    nodes: {},
  };
  for (const node of objects) doc = apply(doc, { type: 'create', node });
  let input: CompositionInput = {
    doc, currentPageId: 'page', overlay: {}, gesture: {}, measured: {},
    selectedNodeIds: [], serverEntries: [], sectionsEnabled: true, frameQuotes: NO_FRAME_QUOTES,
  };
  let nodes = composeCanvasNodes(input);
  let closedSectionIds: string[] = [];
  return {
    state: () => ({ nodes, doc: input.doc, closedSectionIds }),
    update(patch: Partial<CompositionInput>): void {
      input = { ...input, ...patch };
      nodes = composeCanvasNodes(input, nodes);
    },
    dispatch(op: CanvasOp): void {
      if (input.doc === null) throw new Error('Canvas document is not open');
      input = { ...input, doc: apply(input.doc, op) };
      nodes = composeCanvasNodes(input, nodes);
    },
    close(ids: string[]): void {
      closedSectionIds = ids;
    },
  };
}

describe('Designs subscription projection', () => {
  it('does not publish a new snapshot across 50 ordinary Frame drag ticks or their saved echoes', () => {
    const canvas = fixture(Array.from({ length: 50 }, (_, index) => frame(index === 0 ? 'one' : `frame-${index}`, index)));
    const select = createDesignsProjectionSelector();
    const store = createStore(() => canvas.state());
    const initial = select(store.getState());
    let current = initial;
    let publications = 0;
    const unsubscribe = store.subscribe((state) => {
      const next = select(state);
      if (!Object.is(current, next)) publications += 1;
      current = next;
    });
    const tree = spyOn(designTree, 'designTreeRows');
    const facts = spyOn(designRows, 'designRowFacts');
    try {
      for (let tick = 1; tick <= 50; tick += 1) {
        const before = canvas.state().nodes;
        canvas.update({ gesture: { one: { x: 100 + tick, y: 100 + tick } } });
        expect(canvas.state().nodes).not.toBe(before);
        store.setState(canvas.state());
        canvas.dispatch({ type: 'move', id: 'one', x: 100 + tick, y: 100 + tick });
        store.setState(canvas.state());
      }
      expect(publications).toBe(0);
      expect(current).toBe(initial);
      expect(tree).not.toHaveBeenCalled();
      expect(facts).not.toHaveBeenCalled();
    } finally {
      tree.mockRestore();
      facts.mockRestore();
      unsubscribe();
    }
  });

  it('skips derivation for inactive-page order, stale closed Sections and flat geometry changes', () => {
    const canvas = fixture([frame('one'), { ...frame('inactive'), pageId: 'other' }]);
    const select = createDesignsProjectionSelector();
    const initial = select(canvas.state());
    const tree = spyOn(designTree, 'designTreeRows');
    const facts = spyOn(designRows, 'designRowFacts');
    try {
      canvas.dispatch({ type: 'reorder', id: 'inactive', order: 10 });
      expect(select(canvas.state())).toBe(initial);
      canvas.close(['gone']);
      expect(select(canvas.state())).toBe(initial);
      canvas.update({ gesture: { one: { width: 500, height: 600 } } });
      expect(select(canvas.state())).toBe(initial);
      expect(tree).not.toHaveBeenCalled();
      expect(facts).not.toHaveBeenCalled();
      canvas.dispatch({ type: 'rename', id: 'one', name: 'Checkout' });
      expect(select(canvas.state()).rows[0]?.facts.name).toBe('Checkout');
      expect(tree).toHaveBeenCalledTimes(1);
      expect(facts).toHaveBeenCalledTimes(1);
    } finally {
      tree.mockRestore();
      facts.mockRestore();
    }
  });

  it('ignores measurements, browser health and navigation capabilities, but publishes working and selection changes', () => {
    const browser = frame('one');
    const canvas = fixture([browser, frame('two', 1)]);
    const select = createDesignsProjectionSelector();
    const initial = select(canvas.state());
    const overlay = defaultOverlay(browser);
    canvas.update({ measured: { one: { width: 200, height: 300 } }, overlay: { one: { ...overlay, load: { phase: 'gone', navigation: 1 }, canGoBack: true, title: 'Page title' } } });
    expect(select(canvas.state())).toBe(initial);
    canvas.update({ overlay: { one: { ...overlay, working: true } }, selectedNodeIds: ['one'] });
    const next = select(canvas.state());
    expect(next.rows.find((row) => row.id === 'one')).toMatchObject({ isWorking: true, isSelected: true });
    expect(next.selectedId).toBe('one');
    expect(next.rows.find((row) => row.id === 'two')).toBe(initial.rows.find((row) => row.id === 'two'));
  });

  it('preserves empty snapshots and caches identical input references', () => {
    const canvas = fixture([]);
    const select = createDesignsProjectionSelector();
    const initial = select(canvas.state());
    expect(initial.rows).toEqual([]);
    expect(select(canvas.state())).toBe(initial);
    canvas.update({ gesture: {} });
    expect(select(canvas.state())).toBe(initial);
  });

  it('keeps drop indices and document order without exposing geometry', () => {
    const canvas = fixture([frame('one'), frame('two', 1)]);
    const select = createDesignsProjectionSelector();
    const initial = select(canvas.state());
    expect(initial.rows.map((row) => [row.id, row.dropIndex])).toEqual([['two', 0], ['one', 1]]);
    canvas.dispatch({ type: 'reorder', id: 'two', order: 10 });
    const next = select(canvas.state());
    expect(next.rows).toBe(initial.rows);
    expect(next.stack).toEqual([{ id: 'two', order: 10 }, { id: 'one', order: 0 }]);
    expect(next).not.toBe(initial);
    canvas.dispatch({ type: 'reorder', id: 'one', order: 20 });
    expect(select(canvas.state()).rows.map((row) => row.id)).toEqual(['one', 'two']);
  });

  it('publishes rename, insertion, removal and page changes immediately', () => {
    const canvas = fixture([frame('one'), frame('two', 1)]);
    const select = createDesignsProjectionSelector();
    const initial = select(canvas.state());
    canvas.dispatch({ type: 'rename', id: 'one', name: 'Checkout' });
    const renamed = select(canvas.state());
    expect(renamed.rows.find((row) => row.id === 'one')?.facts.name).toBe('Checkout');
    expect(renamed.rows[0]).toBe(initial.rows[0]);
    canvas.dispatch({ type: 'create', node: frame('three', 2) });
    expect(select(canvas.state()).rows.map((row) => row.id)).toEqual(['three', 'two', 'one']);
    canvas.dispatch({ type: 'remove', id: 'three' });
    expect(select(canvas.state()).rows.map((row) => row.id)).toEqual(['two', 'one']);
    canvas.update({ currentPageId: 'other' });
    expect(select(canvas.state()).rows).toEqual([]);
  });

  it('projects every product kind and refreshes text labels without replacing other rows', () => {
    const note: Extract<NewCanvasNode, { kind: 'text' }> = {
      ...frame('note', 1), kind: 'text', name: '', content: { text: 'First draft', size: 'medium' },
    };
    const image: Extract<NewCanvasNode, { kind: 'image' }> = {
      ...frame('image', 2), kind: 'image',
      content: { imageId: 'image', name: 'image.png', originalWidth: 100, originalHeight: 100 },
    };
    const artifact: Extract<NewCanvasNode, { kind: 'artifact' }> = {
      ...frame('artifact', 3), kind: 'artifact',
      content: { artifactId: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', title: 'Checkout' },
    };
    const canvas = fixture([
      frame('frame'),
      note,
      image,
      artifact,
      { ...section('section'), x: 2000 },
    ]);
    const select = createDesignsProjectionSelector();
    const initial = select(canvas.state());
    expect(initial.rows.map((row) => row.facts.kind)).toEqual(['artifact', 'image', 'text', 'browser', 'section']);
    expect(initial.rows[0]?.facts).toMatchObject({ title: 'Checkout', artifactId: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa' });
    canvas.dispatch({ type: 'set-text', id: 'note', text: 'Final draft', width: 100, height: 100 });
    const next = select(canvas.state());
    expect(next.rows[2]?.facts).toMatchObject({ kind: 'text', text: 'Final draft' });
    expect(next.rows[0]).toBe(initial.rows[0]);
    expect(next.rows[3]).toBe(initial.rows[3]);
  });
});

describe('live Section geometry', () => {
  it('leaves the flat fast path as soon as a Section is added and returns after removal', () => {
    const canvas = fixture([frame('one')]);
    const select = createDesignsProjectionSelector();
    const initial = select(canvas.state());
    canvas.update({ gesture: { one: { x: 120 } } });
    expect(select(canvas.state())).toBe(initial);
    canvas.dispatch({ type: 'create', node: section('section') });
    expect(select(canvas.state()).rows.map((row) => [row.id, row.depth])).toEqual([['section', 0], ['one', 1]]);
    canvas.update({ gesture: { one: { x: 1000 } } });
    expect(select(canvas.state()).rows.map((row) => [row.id, row.depth])).toEqual([['one', 0], ['section', 0]]);
    canvas.dispatch({ type: 'remove', id: 'section' });
    const flat = select(canvas.state());
    expect(flat.rows.map((row) => row.id)).toEqual(['one']);
    canvas.update({ gesture: { one: { x: 1100 } } });
    expect(select(canvas.state())).toBe(flat);
  });

  it('updates containment on the very next tick after any number of ignored moves', () => {
    const canvas = fixture([section('section'), { ...frame('one'), x: 1000 }, frame('two', 1)]);
    const select = createDesignsProjectionSelector();
    const initial = select(canvas.state());
    for (let tick = 1; tick <= 50; tick += 1) {
      canvas.update({ gesture: { one: { x: 1000 + tick } } });
      expect(select(canvas.state())).toBe(initial);
    }
    canvas.update({ gesture: { one: { x: 100 } } });
    const inside = select(canvas.state());
    expect(inside.rows.map((row) => [row.id, row.depth, row.dropIndex])).toEqual([
      ['section', 0, -1], ['one', 1, -1], ['two', 1, -1],
    ]);
    expect(inside.stack).toEqual([]);
    canvas.update({ gesture: { one: { x: 1000 } } });
    expect(select(canvas.state()).rows.map((row) => [row.id, row.depth])).toEqual([
      ['one', 0], ['section', 0], ['two', 1],
    ]);
  });

  it('updates reading order immediately but keeps the snapshot while geometry changes without changing the tree', () => {
    const canvas = fixture([section('section'), frame('one'), { ...frame('two', 1), x: 300 }]);
    const select = createDesignsProjectionSelector();
    const initial = select(canvas.state());
    canvas.update({ gesture: { one: { x: 101 } } });
    expect(select(canvas.state())).toBe(initial);
    canvas.update({ gesture: { one: { y: 300 } } });
    expect(select(canvas.state()).rows.map((row) => row.id)).toEqual(['section', 'two', 'one']);
    canvas.update({ gesture: { one: { x: 400, y: 100 } } });
    expect(select(canvas.state()).rows.map((row) => row.id)).toEqual(['section', 'two', 'one']);
  });

  it('updates containment and carets for both Section and child resize', () => {
    const canvas = fixture([section('section', 150), frame('one')]);
    const select = createDesignsProjectionSelector();
    expect(select(canvas.state()).reservesCaret).toBe(false);
    canvas.update({ gesture: { section: { width: 400 } } });
    expect(select(canvas.state()).rows.map((row) => [row.id, row.depth])).toEqual([['section', 0], ['one', 1]]);
    canvas.update({ gesture: { section: { width: 400 }, one: { width: 500 } } });
    expect(select(canvas.state()).reservesCaret).toBe(false);
  });

  it('updates nested Sections, collapse, and selection of a hidden child', () => {
    const canvas = fixture([section('outer'), { ...section('inner', 400), x: 50, y: 50, height: 400 }, frame('one')]);
    const select = createDesignsProjectionSelector();
    expect(select(canvas.state()).rows.map((row) => [row.id, row.depth])).toEqual([['outer', 0], ['inner', 1], ['one', 2]]);
    canvas.close(['inner']);
    canvas.update({ selectedNodeIds: ['one'] });
    const closed = select(canvas.state());
    expect(closed.selectedId).toBe('one');
    expect(closed.rows.map((row) => row.id)).toEqual(['outer', 'inner']);
    expect(closed.rows[1]).toMatchObject({ isOpen: false, hasChildren: true });
    canvas.update({ gesture: { one: { x: 600 } } });
    expect(select(canvas.state()).rows.map((row) => [row.id, row.depth])).toEqual([['outer', 0], ['inner', 1], ['one', 1]]);
    canvas.update({ sectionsEnabled: false });
    expect(select(canvas.state()).rows.map((row) => row.id)).toEqual(['one']);
  });
});
