import type { ChromeSlotsPush, TabsState } from '@studio/events';

export interface ChromeState {
  phase: 'read' | 'subscribed' | 'closed';
  tabs: TabsState;
}

type ChromeUpdate =
  | { kind: 'read' | 'tabs'; tabs: TabsState }
  | { kind: 'slots'; chrome: ChromeSlotsPush }
  | { kind: 'close' };

export function activeTabId(tabs: TabsState): string {
  return tabs.activeId ?? tabs.tabs[0]?.id ?? '';
}

export function updateChromeState(state: ChromeState, update: ChromeUpdate): ChromeState {
  if (state.phase === 'closed') return state;
  switch (update.kind) {
    case 'close':
      return { ...state, phase: 'closed' };
    case 'read':
      return state.phase === 'read' ? { phase: 'subscribed', tabs: update.tabs } : state;
    case 'tabs':
      return { phase: 'subscribed', tabs: update.tabs };
    case 'slots':
      if (update.chrome.tabId === '' || update.chrome.tabId !== activeTabId(state.tabs)) return state;
      return { phase: 'subscribed', tabs: { ...state.tabs, chrome: update.chrome } };
  }
}
