import { expect, it } from 'bun:test';
import type { CanvasDoc, ShareCommand, ShareCopyAnswer, ShareLink, ShareSnapshot } from '@studio/events';
import { createCanvasShare, createShareCopy, type PreparedShare, type ShareAnswer } from './share.js';

const LIVE = { phase: 'shared', url: 'https://example.test/s/example', publishedRevision: 'revision' } as const satisfies ShareSnapshot;

function fixture(options: { start?: ShareSnapshot; afterShare?: ShareSnapshot } = {}) {
  const doc: CanvasDoc = {
    schemaVersion: 1, docId: 'doc', revision: 1, pages: {}, nodes: {
      frame: { id: 'frame', pageId: 'page', kind: 'browser', name: 'Frame', x: 0, y: 0, width: 640, height: 400, order: 0, content: { homeUrl: 'http://localhost:3210/' } },
      sample: { id: 'sample', pageId: 'page', kind: 'sample', name: 'Sample', x: 0, y: 0, width: 640, height: 400, order: 1, content: { sampleId: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', title: 'Sample' } },
    },
  };
  const invocations: unknown[] = [];
  const commands: ShareCommand[] = [];
  let epoch: number | undefined = 1;
  let reads = 0;
  const prepare = createCanvasShare({
    available: () => epoch === undefined ? undefined : { epoch, share: async (target) => {
      invocations.push(target);
      let state: ShareSnapshot = options.start ?? { phase: 'not-shared' };
      return { snapshot: () => state, subscribe: () => () => {}, command: async (command) => {
        commands.push(command);
        state = options.afterShare ?? LIVE;
      } };
    } },
    snapshot: async () => { reads++; return { doc }; },
    source: () => ({ revision: async () => undefined, capture: async () => ({ ok: false, reason: 'unavailable' }) }),
  });
  const controller = new AbortController();
  return { doc, invocations, commands, reads: () => reads, changeAccount: (value?: number) => { epoch = value; }, cancel: () => controller.abort(), prepare: (nodeId: string) => prepare('/project', nodeId, controller.signal, () => true) };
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
  expect(await frame?.()).toEqual({ outcome: 'shared', link: { url: LIVE.url, publishedRevision: 'revision' }, published: true });
  expect(await frame?.()).toEqual({ outcome: 'refused' });
  expect((await sample?.())?.outcome).toBe('shared');
  expect(test.invocations).toEqual([
    { kind: 'frame', projectId: 'doc', docId: 'doc', nodeId: 'frame' },
    { kind: 'sample', projectId: 'doc', docId: 'doc', nodeId: 'sample' },
  ]);
  expect(test.commands).toEqual(['share', 'share']);
});

it('answers the link of an item already live without publishing for it', async () => {
  const test = fixture({ start: LIVE });
  const prepared = await test.prepare('sample');
  expect(await prepared?.()).toEqual({ outcome: 'shared', link: { url: LIVE.url, publishedRevision: 'revision' }, published: false });
  expect(test.commands).toEqual([]);
});

it('publishes again for an item whose link was taken down', async () => {
  const test = fixture({ start: { phase: 'taken-down' } });
  expect(await (await test.prepare('sample'))?.()).toEqual({ outcome: 'shared', link: { url: LIVE.url, publishedRevision: 'revision' }, published: true });
  expect(test.commands).toEqual(['share-again']);
});

it('keeps only the findings the catalog has words for', async () => {
  const test = fixture({ start: { phase: 'needs-review', findings: ['machine-path', 'nonsense' as never] } });
  expect(await (await test.prepare('sample'))?.()).toEqual({ outcome: 'needs-review', findings: ['machine-path'] });
});

it('answers review with its findings instead of publishing', async () => {
  const test = fixture({ start: { phase: 'needs-review', findings: ['machine-path', 'local-address'] } });
  const prepared = await test.prepare('sample');
  expect(await prepared?.()).toEqual({ outcome: 'needs-review', findings: ['machine-path', 'local-address'] });
  expect(test.commands).toEqual([]);
});

it('answers the sharing-disabled and failed phases as themselves', async () => {
  expect(await (await fixture({ start: { phase: 'disabled', reason: 'disabled-by-onlook' } }).prepare('sample'))?.()).toEqual({ outcome: 'disabled' });
  expect(await (await fixture({ start: { phase: 'failed', issue: 'capture' } }).prepare('sample'))?.()).toEqual({ outcome: 'failed', issue: 'capture' });
});

it('answers no link for a provider URL that is not https or carries credentials', async () => {
  for (const url of ['http://example.test/s/example', 'https://user:secret@example.test/s/example']) {
    const test = fixture({ afterShare: { phase: 'shared', url, publishedRevision: 'revision' } });
    expect(await (await test.prepare('sample'))?.()).toEqual({ outcome: 'shared', link: undefined, published: true });
  }
});

it('does not invoke after account change, cancellation or target replacement', async () => {
  const test = fixture();
  const formerAccount = await test.prepare('frame');
  test.changeAccount(2);
  expect((await formerAccount?.())?.outcome).toBe('refused');
  const removedTarget = await test.prepare('frame');
  delete test.doc.nodes['frame'];
  expect((await removedTarget?.())?.outcome).toBe('refused');
  const cancelled = await test.prepare('sample');
  test.cancel();
  expect((await cancelled?.())?.outcome).toBe('refused');
  expect(test.invocations).toEqual([]);
});

it('refuses a target whose content changed between prepare and run', async () => {
  const test = fixture();
  const prepared = await test.prepare('sample');
  const node = test.doc.nodes['sample'];
  if (node?.kind !== 'sample') throw new Error('the fixture lost its Sample');
  node.content = { ...node.content, title: 'Renamed' };
  expect((await prepared?.())?.outcome).toBe('refused');
  expect(test.invocations).toEqual([]);
});

function copyFixture(options: { offered?: boolean; signedIn?: boolean; owns?: () => boolean; answer?: ShareAnswer | (() => Promise<ShareAnswer>); prepared?: boolean } = {}) {
  const copied: ShareLink[] = [];
  const recorded: unknown[] = [];
  let runs = 0;
  const answer = options.answer ?? { outcome: 'shared', link: { url: LIVE.url, publishedRevision: 'revision' }, published: true };
  const run: PreparedShare = async () => {
    runs++;
    return typeof answer === 'function' ? answer() : answer;
  };
  const copy = createShareCopy({
    offered: () => options.offered ?? true,
    signedIn: () => options.signedIn ?? true,
    copy: (link) => { copied.push(link); },
    record: (value) => { recorded.push(value); },
  });
  const call = (nodeId: unknown = 'sample'): Promise<ShareCopyAnswer> => copy({
    senderId: 7,
    nodeId,
    owns: options.owns ?? (() => true),
    prepare: async () => options.prepared === false ? undefined : run,
  });
  return { call, copied, recorded, runs: () => runs };
}

it('copies the link of an item already live and reports no publish', async () => {
  const test = copyFixture({ answer: { outcome: 'shared', link: { url: LIVE.url, publishedRevision: 'revision' }, published: false } });
  expect(await test.call()).toEqual({ outcome: 'copied', published: false });
  expect(test.copied).toEqual([{ url: LIVE.url, publishedRevision: 'revision' }]);
});

it('answers the signed-out reason and never prepares a publish for it', async () => {
  const test = copyFixture({ signedIn: false });
  expect(await test.call()).toEqual({ outcome: 'signed-out' });
  expect(test.runs()).toBe(0);
  expect(test.copied).toEqual([]);
});

it('refuses a call from a view that no longer holds the node’s Project', async () => {
  const test = copyFixture({ owns: () => false });
  expect(await test.call()).toEqual({ outcome: 'refused' });
  expect(test.runs()).toBe(0);
});

it('runs one publish for two gestures on the same node, and answers the second refused', async () => {
  let release: ((answer: ShareAnswer) => void) | undefined;
  const test = copyFixture({ answer: () => new Promise<ShareAnswer>(resolve => { release = resolve; }) });
  const first = test.call();
  const second = await test.call();
  expect(second).toEqual({ outcome: 'refused' });
  release?.({ outcome: 'shared', link: { url: LIVE.url, publishedRevision: 'revision' }, published: true });
  expect(await first).toEqual({ outcome: 'copied', published: true });
  expect(test.runs()).toBe(1);
  expect(test.copied).toHaveLength(1);
});

it('takes one gesture after another, on the same node or a different one', async () => {
  const test = copyFixture();
  expect([await test.call('sample'), await test.call('frame')].map(answer => answer.outcome)).toEqual(['copied', 'copied']);
  expect(test.runs()).toBe(2);
});

it('refuses a gesture on another node while one from the same view is still running', async () => {
  let release: ((answer: ShareAnswer) => void) | undefined;
  const test = copyFixture({ answer: () => new Promise<ShareAnswer>(resolve => { release = resolve; }) });
  const first = test.call('sample');
  expect(await test.call('frame')).toEqual({ outcome: 'refused' });
  release?.({ outcome: 'shared', link: { url: LIVE.url, publishedRevision: 'revision' }, published: true });
  expect(await first).toEqual({ outcome: 'copied', published: true });
  expect(test.runs()).toBe(1);
});

it('copies nothing when the answer carries no link', async () => {
  const test = copyFixture({ answer: { outcome: 'shared', link: undefined, published: true } });
  expect(await test.call()).toEqual({ outcome: 'failed', issue: 'publish' });
  expect(test.copied).toEqual([]);
});

it('discards an answer whose owner stopped being current, writing no clipboard', async () => {
  let owns = true;
  const test = copyFixture({ owns: () => owns, answer: async () => { owns = false; return { outcome: 'shared', link: { url: LIVE.url, publishedRevision: 'revision' }, published: true }; } });
  expect(await test.call()).toEqual({ outcome: 'refused' });
  expect(test.copied).toEqual([]);
});

it('refuses an unprepared gesture and an unusable node id', async () => {
  expect(await copyFixture({ prepared: false }).call()).toEqual({ outcome: 'refused' });
  expect(await copyFixture().call(42)).toEqual({ outcome: 'refused' });
  expect(await copyFixture().call('x'.repeat(129))).toEqual({ outcome: 'refused' });
  expect(await copyFixture({ offered: false }).call()).toEqual({ outcome: 'refused' });
});

it('records the outcome and whether it published, and nothing else', async () => {
  const test = copyFixture();
  await test.call();
  await copyFixture({ signedIn: false }).call();
  expect(test.recorded).toEqual([{ outcome: 'copied', published: true }]);
  expect(JSON.stringify(test.recorded)).not.toContain('example.test');
});
