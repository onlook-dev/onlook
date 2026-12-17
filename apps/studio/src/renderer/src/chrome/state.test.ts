import { describe, expect, it } from 'bun:test';
import type { TabsState } from '@studio/events';
import { updateChromeState, updateSubscription, type ChromeState, type Subscription } from './state.js';

const project: TabsState = {
  tabs: [{ id: 'project', name: 'Project', purpose: 'project' }],
  activeId: 'project',
  canCreate: true,
  isHome: false,
  chrome: { tabId: 'project', slots: { rails: { left: true, right: true } } },
};

const home: TabsState = {
  tabs: [{ id: 'home', name: 'Projects', purpose: 'projects' }, ...project.tabs],
  activeId: 'home',
  canCreate: true,
  isHome: true,
  chrome: { tabId: 'home', slots: { showFolder: true } },
};

const initial: ChromeState = { phase: 'read', tabs: { tabs: [], canCreate: false, isHome: true } };

describe('chrome state', () => {
  it('defines read, push and close in every subscription phase, including rejected stale revisions', () => {
    for (const phase of ['read', 'subscribed', 'closed'] as const) {
      const state: Subscription<number> = { phase, value: 2 };
      expect(updateSubscription(state, 'read', 1)).toEqual(phase === 'read' ? { phase: 'subscribed', value: 1 } : state);
      expect(updateSubscription(state, 'push', 3)).toEqual(phase === 'closed' ? state : { phase: 'subscribed', value: 3 });
      expect(updateSubscription(state, 'push', 1, false)).toBe(state);
      expect(updateSubscription(state, 'close')).toEqual({ phase: 'closed', value: 2 });
    }
  });
  it('accepts an initial read before any subscription update', () => {
    expect(updateChromeState(initial, { kind: 'read', tabs: project })).toEqual({ phase: 'subscribed', tabs: project });
  });

  it('ignores a stale initial read after a newer tabs event', () => {
    const subscribed = updateChromeState(initial, { kind: 'tabs', tabs: home });
    expect(updateChromeState(subscribed, { kind: 'read', tabs: project })).toBe(subscribed);
  });

  it('ignores initial reads and subscription events after the effect closes', () => {
    const closed = updateChromeState(initial, { kind: 'close' });
    expect(updateChromeState(closed, { kind: 'read', tabs: project })).toBe(closed);
    expect(updateChromeState(closed, { kind: 'tabs', tabs: project })).toBe(closed);
    expect(updateChromeState(closed, { kind: 'slots', chrome: project.chrome! })).toBe(closed);
  });

  it('changes the selected slots and Projects state in one update', () => {
    const selected = updateChromeState({ phase: 'subscribed', tabs: project }, { kind: 'tabs', tabs: home });
    expect(selected.tabs).toBe(home);
    expect(selected.tabs.chrome?.slots.rails).toBeUndefined();
    expect(selected.tabs.isHome).toBe(true);
  });

  it('clears outgoing slots when a tabs snapshot has no chrome', () => {
    const withoutChrome = { ...home };
    delete withoutChrome.chrome;
    const selected = updateChromeState({ phase: 'subscribed', tabs: project }, { kind: 'tabs', tabs: withoutChrome });
    expect(selected.tabs.chrome).toBeUndefined();
  });

  it('ignores slots published for a different owner', () => {
    const selected: ChromeState = { phase: 'subscribed', tabs: home };
    expect(updateChromeState(selected, { kind: 'slots', chrome: project.chrome! })).toBe(selected);
  });

  it('applies slots for the current owner without changing the selected tabs', () => {
    const chrome = { tabId: 'project', slots: { rails: { left: false, right: true } } };
    const next = updateChromeState({ phase: 'subscribed', tabs: project }, { kind: 'slots', chrome });
    expect(next.tabs.chrome).toBe(chrome);
    expect(next.tabs.tabs).toBe(project.tabs);
    expect(next.tabs.activeId).toBe('project');
  });
});
