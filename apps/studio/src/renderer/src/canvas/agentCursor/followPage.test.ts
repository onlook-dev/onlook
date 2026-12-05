import { expect, test } from 'bun:test';
import type { CanvasDoc, CanvasNode, OutsideAgentPresence } from '@studio/events';
import { followPageOf, shutterBoxOn } from './geometry.js';

const frame = (id: string, pageId: string): CanvasNode => ({ id, pageId, name: id, x: 0, y: 0, width: 400, height: 300, order: 0, kind: 'text', content: { text: id } }) as unknown as CanvasNode;

const doc = {
  schemaVersion: 1,
  docId: 'd',
  revision: 1,
  pages: { home: { id: 'home', name: 'Home', order: 0 }, ideas: { id: 'ideas', name: 'Ideas', order: 1 } },
  nodes: { a: frame('a', 'home'), b: frame('b', 'ideas') },
} as unknown as CanvasDoc;

const on = (nodeId: string, change: Partial<OutsideAgentPresence> = {}): OutsideAgentPresence => ({ agent: null, move: 1, target: { nodeId }, parked: false, say: null, working: false, fit: 0, ...change });

test("a following person is taken to the page the agent's cursor moves to", () => {
  expect(followPageOf(doc, 'home', on('b'), true)).toBe('ideas');
});

test('the page stays put when the target is on it, the person is not following, the cursor is parked or the object is gone', () => {
  expect(followPageOf(doc, 'home', on('a'), true)).toBeNull();
  expect(followPageOf(doc, 'home', on('b'), false)).toBeNull();
  expect(followPageOf(doc, 'home', on('b', { parked: true }), true)).toBeNull();
  expect(followPageOf(doc, 'home', on('gone'), true)).toBeNull();
  expect(followPageOf(doc, 'home', null, true)).toBeNull();
});

test("a capture's flash shows only on the page the captured Frame is on", () => {
  expect(shutterBoxOn(doc, 'home', 'a')).toEqual({ x: 0, y: 0, width: 400, height: 300 });
  expect(shutterBoxOn(doc, 'home', 'b')).toBeNull();
  expect(shutterBoxOn(doc, 'home', 'gone')).toBeNull();
  expect(shutterBoxOn(null, 'home', 'a')).toBeNull();
});
