import { describe, expect, it } from 'bun:test';
import type { CanvasDoc, CanvasNode, CanvasPageId, OutsideAgentPresence } from '@studio/events';
import { createPresenceDriver } from './presenceDriver.js';

const node = (id: string, pageId: string): CanvasNode => ({ id, pageId, name: id, x: 0, y: 0, width: 400, height: 300, order: 0, kind: 'text', content: { text: id } }) as unknown as CanvasNode;

const doc = {
  schemaVersion: 1,
  docId: 'd',
  revision: 1,
  pages: { home: { id: 'home', name: 'Home', order: 0 }, ideas: { id: 'ideas', name: 'Ideas', order: 1 } },
  nodes: { a: node('a', 'home'), b: node('b', 'ideas') },
} as unknown as CanvasDoc;

const on = (nodeId: string, change: Partial<OutsideAgentPresence> = {}): OutsideAgentPresence => ({ agent: null, move: 1, target: { nodeId }, parked: false, say: null, working: false, fit: 0, ...change });

function rig(startPage: CanvasPageId) {
  let pageId: CanvasPageId = startPage;
  let presence: OutsideAgentPresence | null = null;
  const log: string[] = [];
  const pending: (() => void)[] = [];
  const driver = createPresenceDriver({
    engine: {
      apply: (next) => log.push(`apply ${next?.target?.nodeId ?? 'none'}`),
      enterFresh: () => log.push('enterFresh'),
      refollow: () => log.push('refollow'),
    },
    canvas: () => ({ doc, pageId }),
    turnPage: (next) => {
      log.push(`turn ${next}`);
      pageId = next;
      driver.pageChanged();
    },
    presence: () => presence,
    afterLayout: (run) => pending.push(run),
  });
  const receive = (next: OutsideAgentPresence | null, following: boolean, before: { presence: OutsideAgentPresence | null; following: boolean }) => {
    presence = next;
    driver.presenceChanged({ presence: next, following }, before);
  };
  const personTurns = (next: CanvasPageId) => {
    pageId = next;
    driver.pageChanged();
  };
  const layout = () => pending.splice(0).forEach((run) => run());
  return { driver, log, receive, personTurns, layout, page: () => pageId };
}

describe("the cursor and the person's page", () => {
  it('a following person is taken to the page of a new move, and the cursor enters there once the camera is restored', () => {
    const { log, receive, layout, page } = rig('home');
    receive(on('b'), true, { presence: null, following: true });
    expect(page()).toBe('ideas');
    expect(log).toEqual(['turn ideas', 'enterFresh']);
    layout();
    expect(log.at(-1)).toBe('apply b');
  });

  it('a new line on the same move never takes the person back to the cursor\'s page', () => {
    const { log, receive, page } = rig('home');
    const before = on('b');
    receive(on('b', { say: 'Trying a warmer palette' }), true, { presence: before, following: true });
    expect(page()).toBe('home');
    expect(log).toEqual(['apply b']);
  });

  it('a page the person turns to re-applies the cursor: it leaves a page without its object and returns with it', () => {
    const { log, receive, personTurns, layout } = rig('ideas');
    receive(on('b'), false, { presence: null, following: false });
    personTurns('home');
    layout();
    personTurns('ideas');
    layout();
    expect(log).toEqual(['apply b', 'enterFresh', 'apply b', 'enterFresh', 'apply b']);
  });

  it('only the latest page change applies once laid out', () => {
    const { log, receive, personTurns, layout } = rig('home');
    receive(on('a'), false, { presence: null, following: false });
    personTurns('ideas');
    personTurns('home');
    layout();
    expect(log.filter((line) => line.startsWith('apply'))).toEqual(['apply a', 'apply a']);
  });

  it('pressing Follow takes the person to the cursor\'s page, or brings the cursor back into view on this one', () => {
    const elsewhere = rig('home');
    const presence = on('b');
    elsewhere.receive(presence, true, { presence, following: false });
    expect(elsewhere.page()).toBe('ideas');
    const here = rig('ideas');
    here.receive(presence, true, { presence, following: false });
    expect(here.log).toEqual(['refollow']);
  });
});
