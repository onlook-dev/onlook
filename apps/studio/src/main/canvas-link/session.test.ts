import { describe, expect, it } from 'bun:test';
import type { CanvasDoc } from '@studio/events';
import { createLinkSession, type LinkOutcome, type LinkSessionDeps } from './session.js';

const DOC = { pages: {}, nodes: { a: { id: 'a', kind: 'browser', content: { homeUrl: 'http://localhost:1/' } } } } as unknown as CanvasDoc;

function harness(over: Partial<LinkSessionDeps> = {}) {
  const seen = { publishes: 0, stops: 0, outcomes: [] as LinkOutcome['outcome'][] };
  const ready = Promise.withResolvers<void>();
  const session = createLinkSession({
    canvasOf: () => Promise.resolve(DOC),
    publisher: () => Promise.resolve(async () => {
      seen.publishes += 1;
      await ready.promise;
      return { url: 'https://a-b.trycloudflare.com', stop: () => { seen.stops += 1; } };
    }),
    record: ({ outcome }) => { seen.outcomes.push(outcome); },
    failed: () => undefined,
    changed: () => undefined,
    addTo: () => Promise.resolve('page-2'),
    ...over,
  });
  return { session, seen, finish: () => ready.resolve() };
}

describe('the Canvas link', () => {
  it('publishes once however often Start is pressed, and says whose Canvas is online', async () => {
    const { session, seen, finish } = harness();
    const first = session.start('/one');
    const second = session.start('/one');
    expect(session.status('/one')).toEqual({ phase: 'starting' });
    finish();
    await Promise.all([first, second]);
    expect(seen.publishes).toBe(1);
    expect(session.status('/one')).toEqual({ phase: 'live', url: 'https://a-b.trycloudflare.com', isHere: true });
    expect(session.status('/two')).toMatchObject({ isHere: false });
    session.end();
    expect(seen.stops).toBe(1);
    expect(session.status('/one')).toEqual({ phase: 'off' });
  });

  it('takes down a link that finishes setting up after it was cancelled', async () => {
    const { session, seen, finish } = harness();
    const starting = session.start('/one');
    await new Promise(setImmediate);
    session.end();
    finish();
    await starting;
    expect(seen.stops).toBe(1);
    expect(seen.outcomes).toEqual(['cancelled']);
    expect(session.status('/one')).toEqual({ phase: 'off' });
  });

  it('says why it could not start, to the Project that asked', async () => {
    for (const [over, problem] of [
      [{ canvasOf: () => Promise.resolve(null) }, 'no-frames'],
      [{ publisher: () => Promise.resolve(undefined) }, 'no-cloudflared'],
      [{ publisher: () => Promise.resolve(() => Promise.reject(new Error('refused'))) }, 'failed'],
    ] as const) {
      const { session } = harness(over);
      await session.start('/one');
      expect(session.status('/one')).toEqual({ phase: 'off', problem });
      expect(session.status('/two')).toEqual({ phase: 'off' });
    }
  });

  it('holds a link from a browser until it is added or turned down', async () => {
    const added: string[] = [];
    const { session } = harness({ addTo: (_root, origin) => { added.push(origin); return Promise.resolve('page-2'); } });
    session.offer('https://example.com/');
    expect(session.status('/one')).toEqual({ phase: 'off' });
    session.offer('https://a-b.trycloudflare.com');
    expect(session.status('/one')).toEqual({ phase: 'off', incoming: 'https://a-b.trycloudflare.com' });
    expect(added).toEqual([]);
    session.dismiss();
    expect(session.status('/one')).toEqual({ phase: 'off' });
    session.offer('https://a-b.trycloudflare.com');
    expect(await session.add('/one', 'https://a-b.trycloudflare.com')).toEqual({ phase: 'off', added: { pageId: 'page-2' } });
    expect(added).toEqual(['https://a-b.trycloudflare.com']);
  });

  it('says why a pasted link added nothing', async () => {
    for (const addTo of [() => Promise.resolve(undefined), () => Promise.reject(new Error('refused'))]) {
      const { session } = harness({ addTo });
      expect((await session.add('/one', 'https://example.com')).added).toEqual({ problem: 'bad-link' });
      expect((await session.add('/one', 'a-b.trycloudflare.com')).added).toEqual({ problem: 'unreachable' });
    }
  });
});
