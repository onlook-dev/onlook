/** What the agent's frame tools answer for a Frame showing no page. The mirrored page health is stale under a cover, which unmounts the guest, so every answer is derived from `frameUnderQuote` instead (ONL-3763). */

import {
  frameServerFacts,
  frameUnderQuote,
  isStartableCover,
  matchServerPort,
  type BrowserNode,
  type FrameFacts,
  type FrameHealth,
  type FrameServerCover,
  type FrameShownFacts,
  type FrameShownUnderQuote,
  type ServerClaims,
} from '@studio/events';
import { SERVER_STOPPED, serverWasStopped } from '../server/user-stop.js';

/** A book entry carries the folder its server runs in, which a stop is recorded against. */
type BookClaims = ServerClaims & { folder: string };

export interface FrameServerReading {
  facts: Omit<FrameShownFacts, 'quote' | 'turnRunning'>;
  /** Where the Frame is heading, which is the address its cover was judged on (ONL-2960). */
  url: string;
  /** The book entry answering for that address, so a stop is read for this Frame's own server. */
  endpoint?: { folder: string; port: number };
}

export function frameServerReading(
  entries: readonly BookClaims[],
  node: BrowserNode,
  facts: FrameFacts,
): FrameServerReading {
  const url = facts.targetUrl ?? facts.currentUrl;
  const { cover, serverLive, serverStarting } = frameServerFacts(entries, {
    pointedUrl: url,
    pendingHome: node.content.pendingHomeUrl !== undefined,
  });
  const match = matchServerPort(entries, url);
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

const WHY: Record<FrameServerCover, string> = {
  'non-started': 'its server has not started yet',
  dead: 'its server is not running',
  'users-own': "the person's own server there is not answering",
  occupied: 'another program holds that port',
  container: 'a container holds that port',
};

export interface FrameWithoutPage {
  shown: FrameShownUnderQuote;
  url: string;
  /** The person pressed Stop for the server this Frame points at. */
  userStopped: boolean;
}

/** What a Frame shows, and whether the person stopped the server behind it: the one state every frame tool answers from. */
export function frameWithoutPage(
  worktreePath: string,
  entries: readonly BookClaims[],
  node: BrowserNode,
  facts: FrameFacts,
): FrameWithoutPage {
  const reading = frameServerReading(entries, node, facts);
  return {
    shown: frameUnderQuote(reading.facts),
    url: reading.url,
    userStopped: reading.endpoint !== undefined && serverWasStopped(worktreePath, [reading.endpoint]),
  };
}

/** The person's Stop, which no frame tool asked about before: without it the refusal blamed the agent's timing (ONL-3763). */
export function frameServerStopped(page: FrameWithoutPage): boolean {
  return page.userStopped && page.shown.kind === 'cover' && isStartableCover(page.shown.cover);
}

/** Why the Frame has no page for a script or a screenshot to reach, when main can name it; `undefined` leaves the caller's own refusal. */
export function noPageReason(frameId: string, page: FrameWithoutPage): string | undefined {
  const { shown } = page;
  if (frameServerStopped(page)) {
    return `frame ${frameId} has no live page: ${SERVER_STOPPED} Nothing loads at ${page.url} until they do.`;
  }
  switch (shown.kind) {
    case 'cover':
      return `frame ${frameId} has no live page: ${WHY[shown.cover]} at ${page.url}.`;
    case 'starting':
      return `frame ${frameId} has no live page yet: its server at ${page.url} is starting.`;
    case 'crashed':
      return `frame ${frameId} has no live page: its page crashed. Reload the Frame, or ask the person to.`;
    default:
      return undefined;
  }
}
