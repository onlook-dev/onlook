import type { GitPillDefaults, GitPrFailure, GitSnapshotRow } from './git-status.js';

/** 36, not the design's 38; matches `chrome/tabs/geometry.ts`. */
export const WINDOW_BAR_HEIGHT = 36;

export type TabStatus = 'working' | 'done' | 'waiting';

export interface TabSummary {
  id: string;
  name: string;
  isWorking?: boolean;
  /** `done` is cleared by the host on activation; `waiting` is a condition and outlives being looked at (ONL-2364). */
  status?: TabStatus;
  workspacePath?: string;
  purpose: 'projects' | 'project';
  health?: 'gone' | 'failed';
  recovery?: 'retrying' | 'failed';
}

/** Each tab holds a live renderer and dev server; past this a machine starts to struggle. */
export const MAX_PROJECT_TABS = 9;

export interface TabsState {
  tabs: TabSummary[];
  previews?: { id: string; name: string; sourceId: string }[];
  chrome?: ChromeSlotsPush;
  activeId?: string;
  canCreate: boolean;
  isHome: boolean;
  canReopen?: true;
  isCreatingDraft?: boolean;
  canGoBack?: true;
  canGoForward?: true;
}

export type TabAssignment =
  | { tabId: string; purpose: 'projects' }
  | { tabId: string; purpose: 'project'; workspacePath: string; repoIdentity: string; restoring?: true };

export interface ChromeSlots {
  showFolder?: boolean;
  /** The band takes the screen's own ground and drops its divider, so onboarding reads as one surface (ONL-2625). */
  blendsIntoScreen?: true;
  tabsHidden?: true;
  /** `rightStatus`, the dot on the chat-panel toggle, is absent while that panel is open (ONL-2455). `hasRight` is false where no chat runs, a Project shown in place with in-place-chat off, so the band draws no toggle for it (ONL-3462). */
  rails?: { left: boolean; right: boolean; rightStatus?: TabStatus; hasRight?: false };
  /** Facts, not the derived pill state: `@studio/git-ui` depends on this package, so the chrome runs `pillStateOf` itself. */
  git?: {
    row?: GitSnapshotRow;
    defaults: GitPillDefaults;
    isWorking: boolean;
    /** The action or dropdown pick that started the work; absent reads as the state's own. */
    workingAction?: string;
    failure?: GitPrFailure;
    publishing?: true;
    publishingRefusal?: { context: string; message: string; action: string };
    canSubmit: boolean;
    /** The action main's pen is holding until the turn ends; absent means nothing waits (ONL-2379). */
    queuedAction?: string;
  };
}

export interface ChromeSlotsPush {
  tabId: string;
  slots: ChromeSlots;
  phase?: 'thawing' | 'live';
}

export type ChromeSlotAction =
  /** `closing` is main's last-tab close, an order rather than a press; the chrome never sets it (ONL-2265). */
  | { tabId: string; slot: 'folder'; closing?: true }
  /** `hidden` is main's order to set the rail, not a press; the chrome never sets it (ONL-3492). */
  | { tabId: string; slot: 'rail'; side: 'left' | 'right'; hidden?: boolean }
  | { tabId: string; slot: 'git'; kind: 'action' }
  | { tabId: string; slot: 'git'; kind: 'pick'; option: string };

/** `full`: a light-dismiss popover closes only on a click inside the chrome page, so a shorter extent leaks the click to the tab below. */
export type ChromeExtent =
  | { kind: 'band' }
  | { kind: 'strip'; height: number }
  | { kind: 'full' };

export interface ChromeExtentApplied {
  height: number;
}

/** `editedAt` is the stored thumbnail's write time, ISO: a capture runs only after an edit. */
export interface TabPreview {
  previewUrl?: string;
  editedAt?: string;
  git?: { row: GitSnapshotRow; defaults: GitPillDefaults };
}

export interface TabPresenceFacts {
  /** In front of the person: the active Tab of a focused window. */
  isOnScreen: boolean;
  /** Drawn by the window, focused or not. Work whose result the person can see keys off this one (ONL-3440). */
  isShown: boolean;
}

/** Which end of the band the operating system draws its window buttons over; `none` leaves them in a native title bar above it. */
export type WindowControlsEdge = 'leading' | 'trailing' | 'none';

/** What the window itself is doing, which the band draws around. Both facts travel together, so the band can never hold one of them stale. */
export interface ChromeWindowState {
  isFocused: boolean;
  /** Windows draws no caption buttons in full screen, so the band reserves no room for them there (ONL-3184). */
  isFullScreen: boolean;
}
