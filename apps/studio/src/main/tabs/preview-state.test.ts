import { describe, expect, it } from 'bun:test';
import type { PreviewAction, PreviewState, TabsState } from '@studio/events';
import { PreviewNavigation, PreviewTabs, type PreviewSurface } from './preview-state.js';

const BASE: TabsState = { tabs: [{ id: 'project', name: 'Sample', purpose: 'project' }], activeId: 'project', canCreate: true, isHome: false };

function fixture() {
  const actions: string[] = [];
  const surfaces: PreviewSurface[] = [];
  let changes = 0;
  const tabs = new PreviewTabs({
    changed: () => { changes += 1; },
    selecting: () => actions.push('cancel-wake'),
    create: (id, name, url) => {
      actions.push('create');
      let state: PreviewState = { id, name, url, phase: 'ready', placement: 'attached', revision: 0, canGoBack: false, canGoForward: false };
      const surface: PreviewSurface = {
        senderId: surfaces.length + 10,
        pageId: surfaces.length + 100,
        state: () => state,
        show: () => actions.push('show'), hide: () => actions.push('hide'), layout: () => actions.push('layout'),
        detach: () => { actions.push('detach'); state = { ...state, placement: 'detached' }; },
        attach: () => { actions.push('attach'); state = { ...state, placement: 'attached' }; },
        focus: () => actions.push('focus'), act: (action: PreviewAction) => actions.push(action.kind), dispose: () => actions.push('dispose'),
      };
      surfaces.push(surface);
      return surface;
    },
  });
  return { tabs, actions, surfaces, changes: () => changes };
}

describe('Preview tab ownership', () => {
  it('adds no view, layout, change or navigation work when there are no previews', () => {
    const { tabs, actions, changes } = fixture();
    expect(tabs.decorate(BASE)).toBe(BASE);
    tabs.raise(); tabs.layout(); tabs.hide(); tabs.reconcile(['project']); tabs.dispose();
    expect(actions).toEqual([]);
    expect(changes()).toBe(0);
  });

  it('opens immediately once and selects the existing preview on repeated presses', () => {
    const { tabs, actions, surfaces } = fixture();
    tabs.open('project', 20, 'Home', 'http://localhost:3000/');
    expect(actions).toEqual(['create', 'cancel-wake', 'show', 'focus']);
    expect(tabs.activeId).toBe('preview-1');
    tabs.open('project', 20, 'Home', 'http://localhost:3000/');
    expect(surfaces).toHaveLength(1);
    expect(actions.filter(action => action === 'navigate')).toHaveLength(0);
    expect(tabs.decorate(BASE).tabs.map(tab => tab.purpose)).toEqual(['project', 'preview']);
  });

  it('detaches and reattaches the same surface with exactly zero creates, reloads or navigations', () => {
    const { tabs, actions, surfaces } = fixture();
    tabs.open('project', 20, 'Home', 'http://localhost:3000/');
    const original = surfaces[0];
    actions.length = 0;
    tabs.detach('preview-1');
    expect(tabs.activeId).toBeUndefined();
    expect(tabs.decorate(BASE).tabs).toEqual(BASE.tabs);
    tabs.detach('preview-1');
    expect(actions).toEqual(['detach']);
    tabs.attach('preview-1');
    tabs.attach('preview-1');
    expect(actions).toEqual(['detach', 'attach', 'cancel-wake', 'show', 'focus']);
    expect(surfaces).toEqual([original!]);
    expect(tabs.activeId).toBe('preview-1');
    expect(tabs.stateFor(10)?.placement).toBe('attached');
  });

  it('keeps only one attached preview selected and clears project chrome while it is shown', () => {
    const { tabs, actions } = fixture();
    tabs.open('project', 20, 'Home', 'http://localhost:3000/');
    tabs.open('project', 21, 'About', 'http://localhost:3000/about');
    expect(actions.filter(action => action === 'hide')).toHaveLength(1);
    const state = tabs.decorate({ ...BASE, canGoBack: true, chrome: { tabId: 'project', slots: { showFolder: true } } });
    expect(state.activeId).toBe('preview-2');
    expect(state.chrome?.slots).toEqual({});
    expect(state.canGoBack).toBeUndefined();
    tabs.hide();
    expect(tabs.decorate(BASE).activeId).toBe('project');
  });

  it('focuses a detached duplicate without creating or navigating any page', () => {
    const { tabs, actions } = fixture();
    tabs.open('project', 20, 'Home', 'http://localhost:3000/');
    tabs.detach('preview-1');
    actions.length = 0;
    tabs.open('project', 20, 'Home', 'http://localhost:3000/');
    expect(actions).toEqual(['focus']);
  });

  it('rejects foreign and closed senders and forwards each immediate input exactly once', () => {
    const { tabs, actions } = fixture();
    tabs.open('project', 20, 'Home', 'http://localhost:3000/');
    actions.length = 0;
    tabs.actFrom(99, { kind: 'reload' });
    tabs.actFrom(10, { kind: 'navigate', url: 'http://localhost:3000/about' });
    tabs.actFrom(10, { kind: 'reload' });
    expect(actions).toEqual(['navigate', 'reload']);
    tabs.close('preview-1');
    tabs.actFrom(10, { kind: 'reload' });
    expect(actions).toEqual(['navigate', 'reload', 'dispose']);
    expect(tabs.stateFor(10)).toBeNull();
    expect(tabs.select('preview-1')).toBe(false);
  });

  it('disposes attached and detached previews once when their source closes', () => {
    const { tabs, actions } = fixture();
    tabs.open('project', 20, 'Home', 'http://localhost:3000/');
    tabs.open('project', 21, 'About', 'http://localhost:3000/about');
    tabs.detach('preview-2');
    tabs.reconcile([]); tabs.reconcile([]); tabs.dispose();
    expect(actions.filter(action => action === 'dispose')).toHaveLength(2);
    expect(tabs.count).toBe(0);
  });
});

describe('Preview navigation ownership', () => {
  it('ignores superseded success and failure results', () => {
    const navigation = new PreviewNavigation();
    const first = navigation.begin();
    const second = navigation.begin();
    expect(navigation.finish(first, 'ready')).toBe(false);
    expect(navigation.finish(first, 'failed')).toBe(false);
    expect(navigation.finish(second, 'ready')).toBe(true);
    expect(navigation.finish(second, 'failed')).toBe(false);
    const failed = navigation.begin();
    expect(navigation.finish(failed, 'failed')).toBe(true);
    expect(navigation.finish(failed, 'ready')).toBe(false);
  });

  it('cancels a navigation mid-flight and never accepts a result after close', () => {
    const navigation = new PreviewNavigation();
    const operation = navigation.begin();
    navigation.close();
    expect(navigation.finish(operation, 'ready')).toBe(false);
    expect(navigation.finish(operation, 'failed')).toBe(false);
    expect(navigation.finish(navigation.begin(), 'ready')).toBe(false);
  });
});
