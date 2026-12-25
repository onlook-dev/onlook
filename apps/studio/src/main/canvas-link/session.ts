import type { CanvasDoc, CanvasLinkProblem, CanvasLinkStatus } from '@studio/events';
import { parseShareLink } from './shared.js';
import { sharedFrames, type LiveLink } from './live.js';

export interface LinkOutcome {
  outcome: 'live' | 'cancelled' | 'no_frames' | 'no_cloudflared' | 'failed';
  frames: number;
  origins: number;
}

export interface LinkSessionDeps {
  canvasOf: (root: string) => Promise<CanvasDoc | null>;
  /** Answers how to publish, or `undefined` when this computer has no cloudflared. */
  publisher: () => Promise<((doc: CanvasDoc, signal: AbortSignal) => Promise<LiveLink>) | undefined>;
  record: (result: LinkOutcome) => void;
  failed: (error: unknown) => void;
  /** Puts the Canvas behind a link on the Project's own; `undefined` when the link has none to give. */
  addTo: (root: string, origin: string) => Promise<string | undefined>;
  /** Every Tab's picture of the link is out of date. */
  changed: () => void;
}

/** The app's one Canvas link: none, being set up, or online. */
export function createLinkSession(deps: LinkSessionDeps) {
  let current: { root: string; starting: AbortController } | { root: string; link: LiveLink } | undefined;
  let refused: { root: string; problem: CanvasLinkProblem } | undefined;
  let incoming: string | undefined;

  const phaseFor = (root: string): CanvasLinkStatus => {
    if (current === undefined) return refused?.root === root ? { phase: 'off', problem: refused.problem } : { phase: 'off' };
    if ('link' in current) return { phase: 'live', url: current.link.url, isHere: current.root === root };
    return { phase: 'starting' };
  };

  const status = (root: string): CanvasLinkStatus => (incoming === undefined ? phaseFor(root) : { ...phaseFor(root), incoming });

  /** A link from a browser waits for the person to say yes. */
  const offer = (link: string): void => {
    const origin = parseShareLink(link);
    if (origin === undefined) return;
    incoming = origin;
    deps.changed();
  };

  const dismiss = (): void => {
    if (incoming === undefined) return;
    incoming = undefined;
    deps.changed();
  };

  const add = async (root: string, link: string): Promise<CanvasLinkStatus> => {
    const origin = parseShareLink(link);
    if (origin === undefined) return { ...status(root), added: { problem: 'bad-link' } };
    let pageId: string | undefined;
    try {
      pageId = await deps.addTo(root, origin);
    } catch (error) {
      deps.failed(error);
    }
    if (pageId === undefined) return { ...status(root), added: { problem: 'unreachable' } };
    if (incoming === origin) dismiss();
    return { ...status(root), added: { pageId } };
  };

  /** Synchronous, because quit can't wait for it. */
  const end = (): void => {
    const ending = current;
    current = undefined;
    refused = undefined;
    if (ending === undefined) return;
    if ('link' in ending) ending.link.stop();
    else {
      ending.starting.abort();
      deps.record({ outcome: 'cancelled', frames: 0, origins: 0 });
    }
    deps.changed();
  };

  const start = async (root: string): Promise<void> => {
    if (current !== undefined) return;
    // Claimed before the first await, so a second press can't start a second set of tunnels.
    const starting = new AbortController();
    current = { root, starting };
    refused = undefined;
    deps.changed();
    let frames = 0;
    let origins = 0;
    let problem: CanvasLinkProblem | undefined;
    try {
      const doc = await deps.canvasOf(root);
      if (doc !== null) {
        const shared = sharedFrames(doc);
        frames = shared.frames;
        origins = shared.origins.length;
      }
      if (doc === null || frames === 0) problem = 'no-frames';
      else {
        const publish = await deps.publisher();
        if (starting.signal.aborted) return;
        if (publish === undefined) problem = 'no-cloudflared';
        else {
          const link = await publish(doc, starting.signal);
          if (starting.signal.aborted) {
            link.stop();
            return;
          }
          current = { root, link };
        }
      }
    } catch (error) {
      if (starting.signal.aborted) return;
      deps.failed(error);
      problem = 'failed';
    }
    if (starting.signal.aborted) return;
    if (problem !== undefined) {
      current = undefined;
      refused = { root, problem };
    }
    const outcome = problem === undefined ? 'live' : problem === 'no-frames' ? 'no_frames' : problem === 'no-cloudflared' ? 'no_cloudflared' : 'failed';
    deps.record({ outcome, frames, origins });
    deps.changed();
  };

  return { status, start, end, offer, dismiss, add, url: (): string | undefined => (current !== undefined && 'link' in current ? current.link.url : undefined) };
}
