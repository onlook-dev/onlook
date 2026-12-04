import type { OutsideAgentFollowChange, OutsideAgentName, OutsideAgentPresence, OutsideAgentPresenceEvent } from '@studio/events';
import { canonicalPath } from '../lib/canonical-path.js';
import { createFollow, type Follow } from './follow.js';
import { createPresences, type Presences } from './presence.js';

export interface SeatDeps {
  /** The Project path of the tab in front, or undefined for Home, Settings or a draft. */
  frontPath: () => string | undefined;
  reveal: (cwd: string) => void;
  docIdOf: (cwd: string) => string | undefined;
  emit: (cwd: string, event: OutsideAgentPresenceEvent) => void;
  followChanged?: (why: string) => void;
}

export interface Seats {
  follow: Follow;
  cursors: Presences;
  /** Puts this session's cursor on a Project; null while the person follows another session there, unless that is an earlier session of the same agent, or once this session has ended. */
  place: (seat: string, cwd: string, agent: OutsideAgentName | null, change: Parameters<Presences['update']>[2]) => OutsideAgentPresence | null;
  /** A call from this session that names a Project: keeps its own cursor there, never another session's. */
  noteCall: (seat: string, cwd: string) => void;
  /** Call before a call runs and its answer once it has: a tab the followed session brought forward itself takes following, and that session's cursor, with it. The answer names the Project in front when the call brought it forward or named it. */
  watchFronting: (seat: string, agent: OutsideAgentName | null, named?: string) => () => string | undefined;
  /** This session showed up in the Project in front: with no cursor there yet, its cursor appears on `firstObject`, and following starts as it would at a point_at. */
  arrive: (seat: string, cwd: string | undefined, agent: OutsideAgentName | null, firstObject: () => Promise<string | undefined>) => Promise<void>;
  /** The person follows another session in this Project, whose cursor it keeps. */
  heldByOther: (seat: string, cwd: string) => boolean;
  /** The person's Follow press or stop on a canvas. */
  personFollow: (change: OutsideAgentFollowChange) => void;
  /** The band's press: the agent's last Project, followed. */
  personShow: (cwd: string) => void;
  /** An agent session closed: its cursors and its following go with it, and no call of its own seats it again. */
  end: (seat: string) => void;
}

export function createSeats(deps: SeatDeps): Seats {
  const seatOn = new Map<string, string>();
  const ended = new Set<string>();
  const intents = new Map<string, number>();
  const sessions = new Map<string, { agent: OutsideAgentName | null; order: number }>();
  const follow = createFollow({
    frontPath: deps.frontPath,
    reveal: deps.reveal,
    changed: (why) => {
      deps.followChanged?.(why);
      cursors.resend();
    },
  });
  const cursors = createPresences((cwd, presence) => {
    const holder = seatOn.get(cwd);
    if (presence === null && holder !== undefined) {
      seatOn.delete(cwd);
      follow.left(holder, cwd);
    }
    const docId = deps.docIdOf(cwd);
    if (docId !== undefined) deps.emit(cwd, { docId, presence, following: follow.isFollowingIn(cwd), intent: intents.get(docId) ?? 0 });
  });
  const inFront = (cwd: string | undefined): cwd is string => {
    const front = deps.frontPath();
    return cwd !== undefined && front !== undefined && canonicalPath(front) === canonicalPath(cwd);
  };
  const awaitsCursor = (seat: string, cwd: string | undefined): cwd is string => inFront(cwd) && !ended.has(seat) && (!cursors.hasCursor(cwd) || heldByOther(seat, cwd));
  const heldByOther = (seat: string, cwd: string): boolean => follow.isFollowingIn(cwd) && !follow.isFollowing(seat, cwd);
  const pathOf = (docId: string): string | undefined => [...seatOn.keys()].find((cwd) => deps.docIdOf(cwd) === docId);
  const sessionOf = (seat: string, agent: OutsideAgentName | null): { agent: OutsideAgentName | null; order: number } => {
    const known = sessions.get(seat) ?? { agent, order: sessions.size };
    sessions.set(seat, known);
    return known;
  };
  const succeedsIn = (cwd: string, session: { agent: OutsideAgentName | null; order: number }, holder: string | undefined): boolean => {
    if (holder === undefined || session.agent === null || !follow.isFollowing(holder, cwd)) return false;
    const earlier = sessions.get(holder);
    return earlier?.agent === session.agent && earlier.order < session.order;
  };
  const place: Seats['place'] = (seat, cwd, agent, change) => {
    if (ended.has(seat)) return null;
    const session = sessionOf(seat, agent);
    const holder = seatOn.get(cwd);
    if (heldByOther(seat, cwd)) {
      if (!succeedsIn(cwd, session, holder)) return null;
      follow.start(seat, cwd, 'agent');
    }
    const appears = cursors.presenceOf(cwd) === undefined || holder !== seat;
    seatOn.set(cwd, seat);
    follow.touched(seat, cwd);
    if (appears) follow.appeared(seat, cwd);
    const takenOver = holder !== undefined && holder !== seat && change.say === undefined;
    return cursors.update(cwd, agent, takenOver ? { ...change, say: null } : change);
  };

  return {
    follow,
    cursors,
    heldByOther,
    place,
    noteCall(seat, cwd) {
      if (seatOn.get(cwd) === seat) cursors.noteCall(cwd);
    },
    watchFronting(seat, agent, named) {
      const from = deps.frontPath();
      return () => {
        const to = deps.frontPath();
        if (to === undefined) return undefined;
        const brought = from === undefined || canonicalPath(to) !== canonicalPath(from);
        if (from !== undefined && brought && follow.isFollowing(seat, from)) place(seat, to, agent, {});
        return brought || inFront(named) ? to : undefined;
      };
    },
    async arrive(seat, cwd, agent, firstObject) {
      if (!awaitsCursor(seat, cwd)) return;
      const nodeId = await firstObject();
      if (nodeId !== undefined && awaitsCursor(seat, cwd)) place(seat, cwd, agent, { nodeId });
    },
    personFollow(change) {
      intents.set(change.docId, Math.max(intents.get(change.docId) ?? 0, change.intent));
      const cwd = pathOf(change.docId);
      if (cwd !== undefined) {
        const seat = seatOn.get(cwd);
        if (change.following && seat !== undefined) follow.start(seat, cwd, 'pill');
        else if (!change.following && follow.isFollowingIn(cwd)) follow.stop(change.why);
      }
      cursors.resend();
    },
    personShow(cwd) {
      const seat = seatOn.get(cwd);
      if (seat !== undefined) follow.start(seat, cwd, 'band');
    },
    end(seat) {
      ended.add(seat);
      follow.ended(seat);
      for (const [cwd, holder] of [...seatOn]) if (holder === seat) cursors.leave(cwd);
    },
  };
}
