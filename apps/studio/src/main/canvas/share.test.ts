import { expect, it } from 'bun:test';
import type { CanvasDoc, ShareSnapshot } from '@studio/events';
import { createCanvasShare } from './share.js';

function fixture() {
  const doc: CanvasDoc = {
    schemaVersion: 1, docId: 'doc', revision: 1, pages: {}, nodes: {
      frame: { id: 'frame', pageId: 'page', kind: 'browser', name: 'Frame', x: 0, y: 0, width: 640, height: 400, order: 0, content: { homeUrl: 'http://localhost:3210/' } },
      sample: { id: 'sample', pageId: 'page', kind: 'sample', name: 'Sample', x: 0, y: 0, width: 640, height: 400, order: 1, content: { sampleId: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', title: 'Sample' } },
    },
  };
  const invocations: unknown[] = [];
  let epoch: number | undefined = 1;
  let reads = 0;
  const prepare = createCanvasShare({
    available: () => epoch === undefined ? undefined : { epoch, share: async (target) => {
      let state: ShareSnapshot = { phase: 'not-shared' };
      return { snapshot: () => state, subscribe: () => () => {}, command: async () => {
        invocations.push(target);
        state = { phase: 'shared', url: 'https://example.test/s/example', publishedRevision: 'revision' };
      } };
    } },
    snapshot: async () => { reads++; return { doc }; },
    source: () => ({ revision: async () => undefined, capture: async () => ({ ok: false, reason: 'unavailable' }) }),
  });
  const controller = new AbortController();
  return { doc, invocations, reads: () => reads, changeAccount: (value?: number) => { epoch = value; }, cancel: () => controller.abort(), prepare: (nodeId: string) => prepare('/project', nodeId, controller.signal, () => true) };
}

it('does no canvas work without an available Share action', async () => {
  const test = fixture();
  test.changeAccount();
  expect(await test.prepare('frame')).toBeUndefined();
  expect(test.reads()).toBe(0);
  expect(test.invocations).toEqual([]);
});

it('prepares a one-shot action on a Frame or Sample without invoking it', async () => {
  const test = fixture();
  const frame = await test.prepare('frame');
  const sample = await test.prepare('sample');
  expect(test.invocations).toEqual([]);
  expect(await frame?.()).toBe(true);
  expect(await frame?.()).toBe(false);
  expect(await sample?.()).toBe(true);
  expect(test.invocations).toEqual([
    { kind: 'frame', projectId: 'doc', docId: 'doc', nodeId: 'frame' },
    { kind: 'sample', projectId: 'doc', docId: 'doc', nodeId: 'sample' },
  ]);
});

it('does not invoke after account change, cancellation or target replacement', async () => {
  const test = fixture();
  const formerAccount = await test.prepare('frame');
  test.changeAccount(2);
  expect(await formerAccount?.()).toBe(false);
  const removedTarget = await test.prepare('frame');
  delete test.doc.nodes['frame'];
  expect(await removedTarget?.()).toBe(false);
  const cancelled = await test.prepare('sample');
  test.cancel();
  expect(await cancelled?.()).toBe(false);
  expect(test.invocations).toEqual([]);
});
