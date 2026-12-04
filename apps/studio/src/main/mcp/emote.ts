import { IPC_EMIT, IPC_SEND, type AgentEmoteEvent, type AgentFeeling, type CanvasDocId, type OutsideAgentName } from '@studio/events';
import { canvasPagedSnapshotFor } from '../canvas/index.js';
import { knownCanvasDocId } from '../canvas/registry.js';
import { on } from '../ipc/bridge.js';
import { tabHost } from '../tabs/host.js';
import { views } from '../tabs/views.js';

export const EMOTE_GAP_MS = 3_000;
const ANSWER_MS = 1_000;

type TabSeat = 'none' | 'behind' | 'front';
type FrameSeat = 'none' | 'here' | 'missing' | 'other-page';

export type EmoteDecision =
  | { play: true; seen: 'front' | 'behind'; frameIgnored: boolean }
  | { play: false; why: 'too-soon'; waitMs: number }
  | { play: false; why: 'no-tab' };

export function decideEmote({ now, lastAt, tab, frame }: { now: number; lastAt: number | undefined; tab: TabSeat; frame: FrameSeat }): EmoteDecision {
  if (lastAt !== undefined && now - lastAt < EMOTE_GAP_MS) return { play: false, why: 'too-soon', waitMs: EMOTE_GAP_MS - (now - lastAt) };
  if (tab === 'none') return { play: false, why: 'no-tab' };
  return { play: true, seen: tab, frameIgnored: frame === 'missing' || frame === 'other-page' };
}

const UNHEARD = "Onlook couldn't show it: the Project's canvas isn't showing in its tab right now.";

function replyFor(decision: EmoteDecision): string {
  if (!decision.play) {
    return decision.why === 'too-soon'
      ? `Onlook skipped it: it shows one emote every ${String(EMOTE_GAP_MS / 1_000)} s in a Project. The next can go in ${String(Math.ceil(decision.waitMs / 1_000))} s.`
      : "Onlook skipped it: this Project has no open tab, so the person couldn't see it. open_project opens one.";
  }
  const seen =
    decision.seen === 'front'
      ? 'Onlook showed it.'
      : `Onlook is playing it in the Project's tab, which is behind another tab: the person sees it only if they switch to that tab within about ${String(EMOTE_GAP_MS / 1_000)} s.`;
  return decision.frameIgnored ? `${seen} No Frame on the page in view has that id, so Onlook ignored frameId.` : seen;
}

export interface EmoteSeat {
  now(): number;
  docId(cwd: string): CanvasDocId | undefined;
  tab(cwd: string): TabSeat;
  frame(cwd: string, frameId: string | undefined): Promise<FrameSeat>;
  /** Sends the burst to the Project's canvas; true once the canvas answers that it plays it. */
  send(cwd: string, event: AgentEmoteEvent): Promise<boolean>;
}

export function emotePlayer(seat: EmoteSeat): (cwd: string, request: { feeling: AgentFeeling; from: OutsideAgentName; frameId?: string }) => Promise<string> {
  const lastPlayed = new Map<string, number>();
  let seq = 0;
  return async (cwd, request) => {
    const docId = seat.docId(cwd);
    const tab = docId === undefined ? 'none' : seat.tab(cwd);
    const frame = await seat.frame(cwd, request.frameId);
    const now = seat.now();
    const before = lastPlayed.get(cwd);
    const decision = decideEmote({ now, lastAt: before, tab, frame });
    if (!decision.play || docId === undefined) return replyFor(decision);
    lastPlayed.set(cwd, now);
    seq += 1;
    const heard = await seat.send(cwd, { docId, seq, feeling: request.feeling, from: request.from, frameId: frame === 'here' ? (request.frameId ?? null) : null });
    if (heard) return replyFor(decision);
    if (lastPlayed.get(cwd) === now) {
      if (before === undefined) lastPlayed.delete(cwd);
      else lastPlayed.set(cwd, before);
    }
    return UNHEARD;
  };
}

const answers = new Map<number, { docId: CanvasDocId; heard: () => void }>();
let isListening = false;

function listenForAnswers(): void {
  if (isListening) return;
  isListening = true;
  on(IPC_SEND.agentEmoteShown, (_project, shown) => {
    const waiting = answers.get(shown.seq);
    if (waiting !== undefined && waiting.docId === shown.docId) waiting.heard();
  });
}

const LIVE: EmoteSeat = {
  now: () => Date.now(),
  docId: knownCanvasDocId,
  tab: (cwd) => {
    const host = tabHost();
    const tabId = host?.tabForWorkspace(cwd);
    if (host === undefined || tabId === undefined) return 'none';
    return host.state().activeId === tabId ? 'front' : 'behind';
  },
  frame: async (cwd, frameId) => {
    if (frameId === undefined) return 'none';
    const paged = await canvasPagedSnapshotFor(cwd);
    const node = paged.doc?.nodes[frameId];
    if (node === undefined) return 'missing';
    return paged.currentPageId === undefined || node.pageId === paged.currentPageId ? 'here' : 'other-page';
  },
  send: (cwd, event) =>
    new Promise((done) => {
      listenForAnswers();
      const timer = setTimeout(() => {
        answers.delete(event.seq);
        done(false);
      }, ANSWER_MS);
      answers.set(event.seq, {
        docId: event.docId,
        heard: () => {
          clearTimeout(timer);
          answers.delete(event.seq);
          done(true);
        },
      });
      views.routeTo(cwd, IPC_EMIT.agentEmote, event);
    }),
};

export const playEmote = emotePlayer(LIVE);
