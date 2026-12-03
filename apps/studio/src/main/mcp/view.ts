import { IPC_EMIT, IPC_SEND, type OutsideAgentViewAnswer } from '@studio/events';
import { knownCanvasDocId } from '../canvas/registry.js';
import { onView } from '../ipc/bridge.js';
import { sendToRenderer } from '../tabs/broadcast.js';
import { tabHost } from '../tabs/host.js';

const ANSWER_LIMIT_MS = 4_000;
let nextRequestId = 0;

export type TabPlace = 'front' | 'behind' | 'closed';

export function tabPlaceOf(cwd: string): TabPlace {
  const host = tabHost();
  const tabId = host?.tabForWorkspace(cwd);
  if (host === undefined || tabId === undefined) return 'closed';
  return host.state().activeId === tabId ? 'front' : 'behind';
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
