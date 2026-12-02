import { describe, expect, it } from 'bun:test';
import { TabNavigation } from './navigation.js';

const LIVE = ['home', 'a', 'b'];

function arrive(nav: TabNavigation, delta: -1 | 1, report: (tabId: string, pageId?: string) => void) {
  const place = nav.step(delta);
  if (place !== undefined) report(place.tabId, place.pageId);
  return place;
}

describe('the navigation history', () => {
  it('records Tab switches and fills a Tab\'s first page into its entry', () => {
    const nav = new TabNavigation();
    nav.tabShown('home', LIVE);
    nav.tabShown('a', LIVE);
    nav.pageShown('a', 'p1');
    expect(nav.canGoBack).toBe(true);
    expect(nav.step(-1)).toEqual({ tabId: 'home' });
    expect(nav.step(1)).toEqual({ tabId: 'a', pageId: 'p1' });
  });

  it('is at either end with nothing to step to', () => {
    const nav = new TabNavigation();
    expect(nav.step(-1)).toBeUndefined();
    nav.tabShown('home', LIVE);
    expect(nav.canGoBack).toBe(false);
    expect(nav.canGoForward).toBe(false);
    expect(nav.step(1)).toBeUndefined();
  });

  it('does not record the arrival a step causes, so forward history survives', () => {
    const nav = new TabNavigation();
    nav.tabShown('home', LIVE);
    nav.tabShown('a', LIVE);
    nav.pageShown('a', 'p1');
    nav.pageShown('a', 'p2');
    arrive(nav, -1, (_tab, page) => nav.pageShown('a', page ?? ''));
    expect(nav.canGoForward).toBe(true);
    arrive(nav, -1, (tab) => nav.tabShown(tab, LIVE));
    expect(nav.canGoForward).toBe(true);
    expect(nav.canGoBack).toBe(false);
  });

  it('arrives at the recorded page of a Tab, not the page it last showed', () => {
    const nav = new TabNavigation();
    nav.tabShown('b', LIVE);
    nav.pageShown('b', 'p2');
    nav.tabShown('a', LIVE);
    nav.pageShown('b', 'p1');
    arrive(nav, -1, (tab) => nav.tabShown(tab, LIVE));
    arrive(nav, -1, (tab) => nav.tabShown(tab, LIVE));
    expect(nav.canGoBack).toBe(false);
    expect(nav.canGoForward).toBe(true);
    expect(nav.step(1)).toEqual({ tabId: 'a' });
  });

  it('remembers a background Tab\'s page without recording a visit, and uses it when the Tab is shown', () => {
    const nav = new TabNavigation();
    nav.tabShown('home', LIVE);
    nav.pageShown('a', 'p3', false);
    expect(nav.canGoBack).toBe(false);
    nav.tabShown('a', LIVE);
    expect(nav.step(-1)).toEqual({ tabId: 'home' });
    expect(nav.step(1)).toEqual({ tabId: 'a', pageId: 'p3' });
  });

  it('drops the forward history when a new place is visited after stepping back', () => {
    const nav = new TabNavigation();
    nav.tabShown('home', LIVE);
    nav.tabShown('a', LIVE);
    arrive(nav, -1, (tab) => nav.tabShown(tab, LIVE));
    nav.tabShown('b', LIVE);
    expect(nav.canGoForward).toBe(false);
    expect(nav.step(-1)).toEqual({ tabId: 'home' });
  });

  it('forgets a closed Tab and keeps the current place where it was', () => {
    const nav = new TabNavigation();
    nav.tabShown('a', LIVE);
    nav.tabShown('b', LIVE);
    nav.tabShown('a', LIVE);
    nav.tabShown('home', LIVE);
    arrive(nav, -1, (tab) => nav.tabShown(tab, LIVE));
    nav.tabShown('a', ['home', 'a']);
    expect(nav.canGoForward).toBe(true);
    expect(nav.canGoBack).toBe(false);
    expect(nav.step(1)).toEqual({ tabId: 'home' });
  });

  it('keeps at most a hundred places', () => {
    const nav = new TabNavigation();
    for (let index = 0; index < 150; index += 1) nav.pageShown('a', `p${String(index)}`);
    let steps = 0;
    while (nav.step(-1) !== undefined) steps += 1;
    expect(steps).toBe(99);
  });

  it('sends a Tab that reports another page on to the page being stepped to, once', () => {
    const nav = new TabNavigation();
    nav.tabShown('a', LIVE);
    nav.pageShown('a', 'p1');
    nav.tabShown('b', LIVE);
    nav.step(-1);
    expect(nav.pageShown('a', 'p9')).toBe('p1');
    expect(nav.pageShown('a', 'p1')).toBeUndefined();
    expect(nav.canGoForward).toBe(true);
  });

  it('forgets a deleted page and keeps the current place', () => {
    const nav = new TabNavigation();
    nav.pageShown('a', 'p1');
    nav.pageShown('a', 'p2');
    nav.pageShown('a', 'p3');
    nav.pagesGone('a', ['p2']);
    expect(nav.step(-1)).toEqual({ tabId: 'a', pageId: 'p1' });
    expect(nav.canGoBack).toBe(false);
  });

  it('lets the person pick another page once a step has arrived, instead of sending them back', () => {
    const nav = new TabNavigation();
    nav.pageShown('a', 'p1');
    nav.pageShown('a', 'p2');
    arrive(nav, -1, (tab, page) => nav.pageShown(tab, page ?? ''));
    expect(nav.pageShown('a', 'p3')).toBeUndefined();
    expect(nav.step(-1)).toEqual({ tabId: 'a', pageId: 'p1' });
  });

  it('lets the person switch page after stepping to a Tab whose arrival reported no page', () => {
    const nav = new TabNavigation();
    nav.tabShown('home', LIVE);
    nav.tabShown('b', LIVE);
    arrive(nav, -1, (tab) => nav.tabShown(tab, LIVE));
    nav.tabShown('home', LIVE);
    expect(nav.pageShown('home', 'p7')).toBeUndefined();
  });
});

