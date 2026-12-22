import { afterEach, expect, test } from 'bun:test';
import type { OnlookState, ShareSnapshot } from '@studio/events';
import { useWorkspaceStore } from '../../workspace/store.js';
import { createShareMemory, followProjectChanges, shareSessionIdentity } from './shareMemory.js';

const LIVE: ShareSnapshot = { phase: 'shared', url: 'https://example.test/s/one', publishedRevision: '1' };
const account = (over: Partial<OnlookState> = {}): OnlookState => ({ revision: 1, session: 'signed-in', sessionEpoch: 1, connection: 'connected', me: null, profile: null, ...over });
const held = { docId: 'doc-a', nodeId: 'node-1', session: 'signed-in:1' };

afterEach(() => {
  useWorkspaceStore.setState({ run: 0, workspace: null });
});

test('a confirmed live snapshot is answered for the document, node and session it was confirmed under', () => {
  const memory = createShareMemory();
  expect(memory.peek(held)).toBeUndefined();
  memory.confirm(held, LIVE);
  expect(memory.peek(held)).toEqual(LIVE);
  expect(memory.peek({ ...held, nodeId: 'node-2' })).toBeUndefined();
});

test('the same node under another Canvas document is a different entry', () => {
  const memory = createShareMemory();
  memory.confirm(held, LIVE);
  expect(memory.peek({ ...held, docId: 'doc-b' })).toBeUndefined();
});

test('an entry confirmed under another session identity is not answered', () => {
  const memory = createShareMemory();
  memory.confirm(held, LIVE);
  expect(memory.peek({ ...held, session: 'signed-in:2' })).toBeUndefined();
  expect(memory.peek({ ...held, session: null })).toBeUndefined();
  expect(memory.peek(held)).toEqual(LIVE);
});

test('a confirmed snapshot with no link replaces the remembered live one with nothing', () => {
  const memory = createShareMemory();
  memory.confirm(held, LIVE);
  memory.confirm(held, { phase: 'taken-down' });
  expect(memory.peek(held)).toBeUndefined();
});

test('a confirmed snapshot that still carries the link is remembered through a review', () => {
  const memory = createShareMemory();
  const review: ShareSnapshot = { phase: 'needs-review', findings: ['credential-like'], live: { url: LIVE.url, publishedRevision: '1' } };
  memory.confirm(held, review);
  expect(memory.peek(held)).toEqual(review);
});

test('forgetting one node leaves the others', () => {
  const memory = createShareMemory();
  memory.confirm(held, LIVE);
  memory.confirm({ ...held, nodeId: 'node-2' }, LIVE);
  memory.forget(held);
  expect(memory.peek(held)).toBeUndefined();
  expect(memory.peek({ ...held, nodeId: 'node-2' })).toEqual(LIVE);
});

test('the whole memory is dropped when the Tab opens another Project', () => {
  const memory = createShareMemory();
  const unfollow = followProjectChanges(memory);
  memory.confirm(held, LIVE);
  useWorkspaceStore.setState({ run: 1 });
  expect(memory.peek(held)).toBeUndefined();
  memory.confirm(held, LIVE);
  useWorkspaceStore.setState({ workspace: { workspacePath: '/elsewhere' } as never });
  expect(memory.peek(held)).toBeUndefined();
  unfollow();
});

test('the signed-in session and its epoch name the identity an entry is confirmed under', () => {
  expect(shareSessionIdentity(account())).toBe('signed-in:1');
  expect(shareSessionIdentity(account({ sessionEpoch: 2 }))).not.toBe(shareSessionIdentity(account()));
  expect(shareSessionIdentity(account({ session: 'signed-out' }))).toBeNull();
  expect(shareSessionIdentity(null)).toBeNull();
});
