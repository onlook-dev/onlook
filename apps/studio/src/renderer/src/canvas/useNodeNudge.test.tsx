import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { takeComplaints } from '../testing/dom.js';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { CanvasDoc, CanvasOpEntry, CanvasOpRequest } from '@studio/events';
import { useShortcut } from '../shortcuts/useShortcut.js';
import { dispatchCanvasUndo } from './historyDispatch.js';
import { applyEntryToMirror } from './readModel.js';
import { resetCanvasStoreForTests, useCanvasStore } from './store.js';
import { useNodeNudge } from './useNodeNudge.js';
import { seatCanvasTransport, type CanvasTransport } from './wire.js';

let root: Root | undefined;
let container: HTMLElement;

function CanvasShortcuts() {
  useNodeNudge();
  useShortcut('canvas.duplicate-frame', () => { useCanvasStore.getState().duplicateSelectedFrame(); });
  useShortcut('canvas.undo', dispatchCanvasUndo);
  return null;
}

function PendingScreen({ ready }: { ready: boolean }) {
  useShortcut('ui.nav-back', () => undefined);
  return ready ? <CanvasShortcuts /> : null;
}

function snapshotHistoryTransport() {
  let doc: CanvasDoc = {
    schemaVersion: 1,
    docId: 'nudge-shortcuts',
    revision: 1,
    pages: { main: { id: 'main', name: 'Canvas', order: 0 } },
    nodes: {
      original: {
        id: 'original', pageId: 'main', kind: 'browser', name: 'Frame',
        x: 100, y: 100, width: 300, height: 200, order: 0,
        content: { homeUrl: 'http://localhost:3000' },
      },
    },
  };
  const history: CanvasDoc[] = [];
  const sent: CanvasOpRequest[] = [];
  const transport: CanvasTransport = {
    canvasSnapshot: async () => ({ doc }),
    canvasPageCameras: async () => ({ byPage: {} }),
    canvasOp(request) {
      sent.push(request);
      history.push(doc);
      for (const op of request.ops ?? (request.op ? [request.op] : [])) {
        const entry: CanvasOpEntry = {
          revision: doc.revision + 1, op, author: 'user',
          at: '2026-12-02T00:00:00Z', prior: { kind: 'none' },
        };
        const result = applyEntryToMirror(doc, entry);
        if (result.kind !== 'applied') throw new Error(`Unexpected mirror result: ${result.kind}`);
        doc = result.doc;
        useCanvasStore.getState().applyMirror(doc, entry);
      }
    },
    canvasUndo() {
      const previous = history.pop();
      if (!previous) throw new Error('No canvas history to undo');
      doc = { ...previous, revision: doc.revision + 1 };
      useCanvasStore.getState().replaceDoc(doc);
    },
    canvasRedo: () => undefined,
    canvasViewport: () => undefined,
    canvasCurrentPage: () => undefined,
    canvasFrames: () => undefined,
    onCanvasUpdate: () => () => undefined,
    onCanvasRejected: () => () => undefined,
    onAgentWorkingFrames: () => () => undefined,
    onCanvasFrameQuotes: () => () => undefined,
  };
  seatCanvasTransport(transport);
  useCanvasStore.getState().replaceDoc(doc);
  useCanvasStore.getState().selectFrame('original', false);
  return sent;
}

async function keydown(key: string, init: KeyboardEventInit = {}, target: EventTarget = container) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  await act(async () => { target.dispatchEvent(event); });
  return event;
}

beforeEach(async () => {
  resetCanvasStoreForTests();
  container = document.createElement('div');
  document.body.appendChild(container);
  const mounted = createRoot(container);
  root = mounted;
  await act(async () => { mounted.render(<PendingScreen ready={false} />); });
  await act(async () => { mounted.render(<PendingScreen ready />); });
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = undefined;
  container.remove();
  seatCanvasTransport(null);
  resetCanvasStoreForTests();
  expect(takeComplaints()).toEqual([]);
});

describe('nudge flushing around shared shortcuts', () => {
  for (const modifier of ['metaKey', 'ctrlKey'] as const) {
    it(`saves a nudge before late duplicate with ${modifier}, so undo removes the duplicate first`, async () => {
      const sent = snapshotHistoryTransport();
      await keydown('ArrowRight');
      expect(sent).toEqual([]);
      expect(useCanvasStore.getState().nodes[0]?.position).toEqual({ x: 101, y: 100 });

      await keydown('d', { [modifier]: true });
      expect(sent.map((request) => request.op?.type)).toEqual(['move', 'duplicate']);
      expect(useCanvasStore.getState().nodes).toHaveLength(2);

      await keydown('z', { [modifier]: true });
      expect(useCanvasStore.getState().nodes.map((node) => node.id)).toEqual(['original']);
      expect(useCanvasStore.getState().doc?.nodes.original?.x).toBe(101);

      await keydown('z', { [modifier]: true });
      expect(useCanvasStore.getState().doc?.nodes.original?.x).toBe(100);
    });
  }

  it('leaves target-owned arrows in bubble phase', async () => {
    const sent = snapshotHistoryTransport();
    const target = document.createElement('div');
    container.appendChild(target);
    target.addEventListener('keydown', (event) => { event.preventDefault(); });
    await keydown('ArrowRight', {}, target);
    expect(useCanvasStore.getState().gesture).toEqual({});
    expect(sent).toEqual([]);
    expect(useCanvasStore.getState().nodes[0]?.position).toEqual({ x: 100, y: 100 });
  });

  it('does not nudge editable targets or arrow widgets', async () => {
    snapshotHistoryTransport();
    for (const role of ['menu', 'listbox', 'tablist', 'radiogroup']) {
      const widget = document.createElement('div');
      widget.setAttribute('role', role);
      const target = document.createElement('button');
      widget.appendChild(target);
      container.appendChild(widget);
      expect((await keydown('ArrowRight', {}, target)).defaultPrevented).toBe(false);
    }
    const input = document.createElement('input');
    container.appendChild(input);
    expect((await keydown('ArrowRight', {}, input)).defaultPrevented).toBe(false);
    expect(useCanvasStore.getState().gesture).toEqual({});
  });

  it('keeps arrows and modifier-only presses in the same pending burst', async () => {
    const sent = snapshotHistoryTransport();
    await keydown('ArrowRight');
    for (const modifier of ['Shift', 'Alt', 'Meta', 'Control']) await keydown(modifier);
    await keydown('ArrowRight', { shiftKey: true });
    expect(sent).toEqual([]);
    expect(useCanvasStore.getState().nodes[0]?.position).toEqual({ x: 111, y: 100 });
    await keydown('x');
    expect(sent.map((request) => request.op)).toEqual([{ type: 'move', id: 'original', x: 111, y: 100 }]);
  });
});
