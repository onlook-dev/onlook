import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { WINDOW_BAR_HEIGHT, type ChromeSlotAction, type ChromeWindowState, type TabPreview, type TabsState } from '@studio/events';
import { useShortcut } from '../shortcuts/index.js';
import type { GitDropdownOption } from '@studio/git-ui';

import '../styles.css';
import { installRendererErrorHooks } from '../errors.js';
import { trackInputModality } from '../inputModality.js';
import { trackTooltipWarmth } from '../tooltipWarmth.js';
import { initPerfTelemetry } from '../perf/index.js';
import { log } from '../log.js';
import { registerStudioIcons } from '../icons/registry.js';
import { RegionErrorBoundary } from '../RegionErrorBoundary.js';
import { htmlLang } from '@studio/i18n';
import { AstryxLanguage } from '../AstryxLanguage.js';
import { TopBar } from './TopBar.js';
import { TabRecovery } from './TabRecovery.js';
import { sendsSlotAction } from './slots.js';
import { activeTabId, updateChromeState, updateSubscription, type ChromeState, type Subscription } from './state.js';
import type { StudioTab } from './tabs/Tab.js';

// Module scope: runs before the first render.
installRendererErrorHooks('chrome');
document.documentElement.lang = htmlLang();
registerStudioIcons();
trackInputModality();
trackTooltipWarmth();
void initPerfTelemetry({ bridge: window.studioChrome });
log('renderer').info('chrome view mounted');

const previewTab = (id: string): Promise<TabPreview> => window.studioChrome.tabPreview(id);

const EMPTY: TabsState = { tabs: [], canCreate: false, isHome: true };

// Starting blurred would flash the stand-in lights under the real ones; starting in full screen would drop the caption reserve for a frame.
const WINDOW_AT_REST: ChromeWindowState = { isFocused: true, isFullScreen: false };

function Chrome(): React.JSX.Element {
  const [state, setState] = useState<TabsState>(EMPTY);
  const [windowState, setWindowState] = useState<ChromeWindowState>(WINDOW_AT_REST);
  const [isChordHintHeld, setIsChordHintHeld] = useState(false);
  useShortcut('ui.nav-back', () => window.studioChrome.navBack());
  useShortcut('ui.nav-forward', () => window.studioChrome.navForward());

  useEffect(() => {
    let current: ChromeState = { phase: 'read', tabs: EMPTY };
    const apply = (update: Parameters<typeof updateChromeState>[1]): void => {
      const next = updateChromeState(current, update);
      if (next === current) return;
      current = next;
      if (current.phase !== 'closed') setState(current.tabs);
    };
    // The pull loses to the first push: an answer still in flight would put back the state the band has already been told (ONL-3184).
    let currentWindow: Subscription<ChromeWindowState> = { phase: 'read', value: WINDOW_AT_REST };
    const tellWindow = (kind: 'read' | 'push' | 'close', next: ChromeWindowState): void => {
      const told = updateSubscription(currentWindow, kind, next);
      if (told === currentWindow) return;
      currentWindow = told;
      if (told.phase !== 'closed') setWindowState(told.value);
    };
    const offTabs = window.studioChrome.onTabsChanged((tabs) => apply({ kind: 'tabs', tabs }));
    const offSlots = window.studioChrome.onSlots((chrome) => apply({ kind: 'slots', chrome }));
    const offWindow = window.studioChrome.onWindowState((next) => tellWindow('push', next));
    const offChord = window.studioChrome.onChordHint((hint) => setIsChordHintHeld(hint.isHeld));
    // Answered from a record main already holds, not a data read at mount (ONL-1948).
    void window.studioChrome.tabsState().then((tabs) => apply({ kind: 'read', tabs }));
    void window.studioChrome.windowState().then((next) => tellWindow('read', next));
    return () => {
      apply({ kind: 'close' });
      tellWindow('close', currentWindow.value);
      offTabs();
      offSlots();
      offWindow();
      offChord();
    };
  }, []);

  const activeId = activeTabId(state);
  const recovery = state.tabs.find((tab) => tab.id === activeId)?.recovery;
  const projection = state.chrome?.tabId === activeId ? state.chrome : undefined;
  const slots = projection?.slots ?? {};
  // Keyed on the tab's purpose, not on whether its project exists: that withheld the chip for the whole worktree cut (ONL-2244).
  const tabs: StudioTab[] = state.tabs.filter((tab) => tab.purpose !== 'projects').map((tab) => ({
    id: tab.id,
    name: tab.name,
    ...(tab.isWorking === undefined ? {} : { isWorking: tab.isWorking }),
    ...(tab.status === undefined ? {} : { status: tab.status }),
    ...(tab.health === undefined ? {} : { health: tab.health }),
  })).flatMap(tab => [tab, ...(state.previews ?? []).filter(preview => preview.sourceId === tab.id).map(preview => ({ id: preview.id, name: preview.name, isPreview: true as const }))]);

  const act = (action: ChromeSlotAction): void => {
    if (sendsSlotAction(action, { activeId, projectedTabId: projection?.tabId ?? '' })) {
      window.studioChrome.action(action);
    }
  };

  return (
    <>
    <TopBar
      windowControls={window.studioChrome.windowControls}
      tabs={tabs}
      activeTabId={activeId}
      canCreate={state.canCreate}
      isHome={state.isHome}
      isWindowFocused={windowState.isFocused}
      isFullScreen={windowState.isFullScreen}
      isChordHintHeld={isChordHintHeld}
      onSelectTab={(id) => window.studioChrome.selectTab(id)}
      onCloseTab={(id) => window.studioChrome.closeTab(id)}
      onNewTab={() => window.studioChrome.newTab()}
      onNewDraft={() => window.studioChrome.newDraft()}
      isCreatingDraft={state.isCreatingDraft === true}
      canReopen={state.canReopen === true}
      onReopenTab={() => window.studioChrome.reopenTab()}
      onRenameTab={(id, name) => window.studioChrome.renameTab(id, name)}
      onReorderTab={(id, toIndex) => window.studioChrome.reorderTab(id, toIndex)}
      onReloadTab={(id) => window.studioChrome.reloadTab(id)}
      onPreviewTab={previewTab}
      onPreviewMenu={id => window.studioChrome.previewMenu(id)}
      onPreviewTearOff={id => window.studioChrome.previewTearOff(id)}
      slots={slots}
      canGoBack={state.canGoBack === true}
      canGoForward={state.canGoForward === true}
      onBack={() => window.studioChrome.navBack()}
      onForward={() => window.studioChrome.navForward()}
      onFolder={() => act({ tabId: activeId, slot: 'folder' })}
      onToggleRail={(side) => act({ tabId: activeId, slot: 'rail', side })}
      onGitAction={() => act({ tabId: activeId, slot: 'git', kind: 'action' })}
      onGitPick={(option: GitDropdownOption) =>
        act({ tabId: activeId, slot: 'git', kind: 'pick', option })
      }
    />
    {recovery !== undefined && (
      <div style={{ position: 'fixed', inset: `${String(WINDOW_BAR_HEIGHT)}px 0 0` }}>
        <TabRecovery phase={recovery} onReload={() => window.studioChrome.reloadTab(activeId)} />
      </div>
    )}
    </>
  );
}

const container = document.getElementById('root');
if (!container) throw new Error('#root missing from chrome.html');
createRoot(container).render(
  <StrictMode>
    <AstryxLanguage>
      <RegionErrorBoundary region="chrome">
        <Chrome />
      </RegionErrorBoundary>
    </AstryxLanguage>
  </StrictMode>,
);

// Half of the show gate: the window appears once this band and the first tab's surface have both committed (ONL-1948).
window.studioChrome.uiReady();
