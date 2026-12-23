/** What the agent's frame tools answer for a Frame showing no page. The mirrored page health is stale under a cover, which unmounts the guest, so every answer is derived from `frameUnderQuote` instead (ONL-3763). */

import {
  frameServerFacts,
  frameUnderQuote,
  isStartableCover,
  type BrowserNode,
  type FrameFacts,
  type FrameHealth,
  type FrameShownFacts,
  type FrameShownUnderQuote,
  type ServerClaims,
} from '@studio/events';
import { frameShownWords } from '../../instructions/frame-shown.js';
import { SERVER_STOPPED, type ServerEndpoint } from '../server/user-stop.js';

/** A book entry carries the folder its server runs in, which a stop is recorded against. */
type BookClaims = ServerClaims & { folder: string };

export interface FrameServerReading {
  facts: Omit<FrameShownFacts, 'quote' | 'turnRunning'>;
  /** Where the Frame is heading, which is the address its cover was judged on (ONL-2960). */
  url: string;
  /** The book entry answering for that address, so a stop is read for this Frame's own server. */
  endpoint?: ServerEndpoint;
}

export function frameServerReading(
  entries: readonly BookClaims[],
  node: BrowserNode,
  facts: FrameFacts,
): FrameServerReading {
  const url = facts.targetUrl ?? facts.currentUrl;
  const { cover, serverLive, serverStarting, match } = frameServerFacts(entries, {
    pointedUrl: url,
    pendingHome: node.content.pendingHomeUrl !== undefined,
  });
  return {
    facts: {
      health: facts.health,
      cover,
      serverLive,
      serverStarting,
      loadFailed: facts.loadFailed === true,
      crashed: facts.crashed === true,
    },
    url,
    ...(match === undefined ? {} : { endpoint: { folder: match.entry.folder, port: match.port.port } }),
  };
}

const HEALTH: Record<FrameShownUnderQuote['kind'], FrameHealth> = {
  page: 'live',
  loading: 'loading',
  starting: 'loading',
  cover: 'unreachable',
  'load-failed': 'unreachable',
  crashed: 'unreachable',
  unreachable: 'unreachable',
};

/** The health of what the Frame shows, not of the page it last held: a covered Frame reads live until its guest's next push, which never comes. */
export function agentFrameHealth(shown: FrameShownUnderQuote): FrameHealth {
  return HEALTH[shown.kind];
}

export interface FrameWithoutPage {
  shown: FrameShownUnderQuote;
  url: string;
  userStopped: boolean;
}

/** What the Frame shows, and whether the person stopped the server behind it: the one state every frame tool answers from. */
export function frameWithoutPage(
  stopped: (endpoint: ServerEndpoint) => boolean,
  entries: readonly BookClaims[],
  node: BrowserNode,
  facts: FrameFacts,
): FrameWithoutPage {
  const reading = frameServerReading(entries, node, facts);
  return {
    shown: frameUnderQuote(reading.facts),
    url: reading.url,
    userStopped: reading.endpoint !== undefined && stopped(reading.endpoint),
  };
}

/** Whether the person's Stop explains this cover; without it a stopped server reads as the agent's bad timing (ONL-3763). */
export function frameServerStopped(page: FrameWithoutPage): boolean {
  return page.userStopped && page.shown.kind === 'cover' && isStartableCover(page.shown.cover);
}

/** Why the Frame has no page for a script, a read or a screenshot to reach; `undefined` leaves the caller's own refusal. */
export function noPageReason(frameId: string, page: FrameWithoutPage, covers: boolean): string | undefined {
  const words = frameShownWords(page.shown, {
    covers,
    ...(frameServerStopped(page) ? { stopped: SERVER_STOPPED } : {}),
  });
  return words === undefined ? undefined : `frame ${frameId} has no live page at ${page.url}. ${words}`;
}
