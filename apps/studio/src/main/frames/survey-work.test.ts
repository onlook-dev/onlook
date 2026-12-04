import { expect, it } from 'bun:test';
import { createSharingSurveyCache, type GuestList } from './sharing.js';

function fixture() {
  let surveys = 0;
  let traversals = 0;
  let notifications = 0;
  const ticks: { run: () => void; cancelled: boolean }[] = [];
  const guests = Array.from({ length: 100 }, (_, index) => ({
    isDestroyed: () => false, getOSProcessId: () => index + 100,
    get mainFrame() { traversals += 1; return { framesInSubtree: [{ detached: false, frameTreeNodeId: index, osProcessId: index + 100 }] }; },
  }));
  const source: GuestList = () => { surveys += 1; return guests; };
  const cache = createSharingSurveyCache({
    schedule: run => { const tick = { run, cancelled: false }; ticks.push(tick); return () => { tick.cancelled = true; }; },
    changed: read => { notifications += 1; for (const guest of guests) read(source).isolated(guest); },
  });
  const tick = () => { const next = ticks.shift(); if (!next) throw new Error('No scheduled turn'); if (!next.cancelled) next.run(); };
  return { source, cache, guests, tick, ticks, surveys: () => surveys, traversals: () => traversals, notifications: () => notifications };
}

it('a burst of frame events rebuilds one sharing survey per turn, reused by every busy check', () => {
  const test = fixture();
  try {
    for (let index = 0; index < 1000; index++) test.cache.invalidate();
    expect(test.surveys()).toBe(0);
    expect(test.ticks).toHaveLength(1);
    test.tick();
    expect(test.surveys()).toBe(1);
    expect(test.traversals()).toBe(100);
    expect(test.notifications()).toBe(1);
    for (let index = 0; index < 1000; index++) expect(test.cache.read(test.source).isolated(test.guests[0]!)).toBe(true);
    expect(test.surveys()).toBe(1);
    for (let index = 0; index < 1000; index++) test.cache.invalidate();
    expect(test.cache.read(test.source).isolated(test.guests[0]!)).toBe(false);
    expect(test.surveys()).toBe(1);
    test.tick();
    expect(test.surveys()).toBe(2);
    expect(test.traversals()).toBe(200);
    expect(test.notifications()).toBe(2);
    test.tick();
    expect(test.ticks).toHaveLength(0);
    expect(test.notifications()).toBe(2);
  } finally {
    test.cache.dispose();
  }
});

it('a cancelled survey turn and its late callback never rebuild or notify', () => {
  const test = fixture();
  test.cache.invalidate();
  const late = test.ticks[0]!.run;
  test.cache.dispose();
  late();
  test.cache.invalidate();
  expect(test.cache.read(test.source).isolated(test.guests[0]!)).toBe(false);
  expect(test.surveys()).toBe(0);
  expect(test.notifications()).toBe(0);
});

it('a prior turn callback cannot release or publish over the current turn', () => {
  const test = fixture();
  try {
    test.cache.invalidate();
    const old = test.ticks[0]!.run;
    test.tick();
    test.cache.invalidate();
    old();
    expect(test.cache.read(test.source).isolated(test.guests[0]!)).toBe(false);
    expect(test.notifications()).toBe(1);
    test.tick();
    expect(test.surveys()).toBe(2);
    expect(test.notifications()).toBe(2);
  } finally {
    test.cache.dispose();
  }
});
