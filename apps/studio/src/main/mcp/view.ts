import { IPC_EMIT, IPC_SEND, type OutsideAgentViewAnswer } from '@studio/events';
import { knownCanvasDocId } from '../canvas/registry.js';
import { onView } from '../ipc/bridge.js';
import { sendToRenderer } from '../tabs/broadcast.js';
import { tabHost } from '../tabs/host.js';
import { settingsShownIn } from '../tabs/settings-shown.js';

const ANSWER_LIMIT_MS = 4_000;
let nextRequestId = 0;

export type TabPlace = 'front' | 'behind' | 'closed';

export function tabPlaceOf(cwd: string): TabPlace {
  const host = tabHost();
  const tabId = host?.tabForWorkspace(cwd);
  if (host === undefined || tabId === undefined) return 'closed';
  return host.state().activeId === tabId ? 'front' : 'behind';
}

export type TabWake = 'closed' | 'failed' | 'asleep' | 'awake';

/** A tab with no renderer, or a frozen one, can't answer a view request. */
export function tabWakeOf(cwd: string): TabWake {
  const host = tabHost();
  const tabId = host?.tabForWorkspace(cwd);
  if (host === undefined || tabId === undefined) return 'closed';
  const health = host.state().tabs.find((tab) => tab.id === tabId)?.health;
  if (health === 'failed' || health === 'gone') return 'failed';
  const contents = host.contentsFor(tabId);
  return contents === undefined || contents.isDestroyed() || host.isFrozen(tabId) ? 'asleep' : 'awake';
}

export interface ScreenNow {
  settingsOpen: boolean;
  /** Hidden or minimized only: main can't tell when another window covers Onlook's. */
  windowOnScreen: boolean;
}

export function screenNow(): ScreenNow {
  const host = tabHost();
  if (host === undefined) return { settingsOpen: false, windowOnScreen: false };
  const front = host.activeContents();
  return { settingsOpen: front !== undefined && settingsShownIn(front.id), windowOnScreen: host.window.isVisible() && !host.window.isMinimized() };
}

/** What the person's view of this Project's canvas shows; null when its tab could not answer. */
export function readPersonView(cwd: string, settle: boolean): Promise<OutsideAgentViewAnswer | null> {
  const host = tabHost();
  const tabId = host?.tabForWorkspace(cwd);
  const contents = tabId === undefined ? undefined : host?.contentsFor(tabId);
  const docId = knownCanvasDocId(cwd);
  if (contents === undefined || contents.isDestroyed() || docId === undefined) return Promise.resolve(null);
  nextRequestId += 1;
  const requestId = nextRequestId;
  return new Promise((resolve) => {
    const done = (answer: OutsideAgentViewAnswer | null): void => {
      clearTimeout(timer);
      if (!contents.isDestroyed()) unhear();
      resolve(answer);
    };
    const unhear = onView(contents, IPC_SEND.outsideAgentViewed, (_event, answer) => {
      if (answer?.requestId === requestId) done(answer);
    });
    const timer = setTimeout(() => done(null), ANSWER_LIMIT_MS);
    sendToRenderer(contents, IPC_EMIT.outsideAgentView, { requestId, docId, settle });
  });
}
