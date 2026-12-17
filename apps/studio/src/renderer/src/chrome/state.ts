import type { ChromeSlotsPush, TabsState } from '@studio/events';

export interface Subscription<Value> {
  phase: 'read' | 'subscribed' | 'closed';
  value: Value;
}

export function updateSubscription<Value>(state: Subscription<Value>, kind: 'read' | 'push' | 'close', value = state.value, accepts = true): Subscription<Value> {
  if (state.phase === 'closed' || !accepts || (kind === 'read' && state.phase !== 'read')) return state;
  return kind === 'close' ? { ...state, phase: 'closed' } : { phase: 'subscribed', value };
}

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
  if (update.kind === 'slots' && (update.chrome.tabId === '' || update.chrome.tabId !== activeTabId(state.tabs))) return state;
  const value = update.kind === 'slots' ? { ...state.tabs, chrome: update.chrome } : update.kind === 'close' ? state.tabs : update.tabs;
  const next = updateSubscription({ phase: state.phase, value: state.tabs }, update.kind === 'tabs' || update.kind === 'slots' ? 'push' : update.kind, value);
  return next.phase === state.phase && next.value === state.tabs ? state : { phase: next.phase, tabs: next.value };
}
