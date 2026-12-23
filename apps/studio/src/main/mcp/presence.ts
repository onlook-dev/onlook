import { OUTSIDE_AGENT_LINE_LIMIT, type OutsideAgentName, type OutsideAgentPresence } from '@studio/events';

export const IDLE_PARK_MS = 45_000;
export const LEAVE_MS = 90_000;
export const LINE_MS = 30_000;

interface CursorChange {
  nodeId?: string;
  selector?: string;
  say?: string | null;
  working?: boolean;
  parked?: boolean;
  fit?: boolean;
}

interface Seat {
  presence: OutsideAgentPresence;
  toPark?: ReturnType<typeof setTimeout>;
  toLeave?: ReturnType<typeof setTimeout>;
  toQuiet?: ReturnType<typeof setTimeout>;
}

/** `plain` clears itself after LINE_MS; `working` shimmers and holds the cursor out of parking until the agent replaces it. */
type LinePhase = 'none' | 'plain' | 'working';

interface Line {
  say: string | null;
  working: boolean;
}

export interface Presences {
  update: (cwd: string, agent: OutsideAgentName | null, change: CursorChange) => OutsideAgentPresence;
  noteCall: (cwd: string) => void;
  leave: (cwd: string) => void;
  presenceOf: (cwd: string) => OutsideAgentPresence | undefined;
  hasCursor: (cwd: string) => boolean;
  /** Sends every live cursor again, as it stands. */
  resend: () => void;
  /** The Projects a cursor is on now. */
  paths: () => string[];
}

function lineOf(say: string | null): string | null {
  if (say === null) return null;
  const line = say.replace(/\s+/g, ' ').trim();
  return line === '' ? null : line.slice(0, OUTSIDE_AGENT_LINE_LIMIT);
}

const linePhaseOf = (presence: OutsideAgentPresence): LinePhase => (presence.say === null ? 'none' : presence.working ? 'working' : 'plain');

const beside = (say: string | null, working: boolean): Line => ({ say, working: say !== null && working });

/** Every park, asked for or idle, carries only the line it brings: what the agent said while working never outlives the work (ONL-3764). */
const NO_LINE: Line = beside(null, false);

function lineAfter(before: OutsideAgentPresence, change: CursorChange): Line {
  if (change.say !== undefined) return beside(lineOf(change.say), change.working === true);
  if (change.parked === true) return NO_LINE;
  return beside(before.say, change.working ?? before.working);
}

/** The changes that write the line, so its own clock starts over; every other change leaves a plain line on the clock it was said on. */
const writesLine = (change: CursorChange): boolean => change.say !== undefined || change.working !== undefined || change.parked === true;

export function createPresences(emit: (cwd: string, presence: OutsideAgentPresence | null) => void): Presences {
  const seats = new Map<string, Seat>();
  let moves = 0;

  const clear = (seat: Seat, which: 'toPark' | 'toLeave' | 'toQuiet'): void => {
    if (seat[which] !== undefined) clearTimeout(seat[which]);
    seat[which] = undefined;
  };

  const publish = (cwd: string, seat: Seat, presence: OutsideAgentPresence): void => {
    seat.presence = presence;
    emit(cwd, presence);
  };

  const leave = (cwd: string): void => {
    const seat = seats.get(cwd);
    if (seat === undefined) return;
    clear(seat, 'toPark');
    clear(seat, 'toLeave');
    clear(seat, 'toQuiet');
    seats.delete(cwd);
    emit(cwd, null);
  };

  const armQuiet = (cwd: string, seat: Seat): void => {
    clear(seat, 'toPark');
    clear(seat, 'toLeave');
    seat.toLeave = setTimeout(() => leave(cwd), LEAVE_MS);
    if (seat.presence.parked || linePhaseOf(seat.presence) === 'working') return;
    seat.toPark = setTimeout(() => {
      if (seats.get(cwd) !== seat || seat.presence.parked) return;
      publish(cwd, seat, { ...seat.presence, parked: true, ...NO_LINE });
    }, IDLE_PARK_MS);
  };

  const armLine = (cwd: string, seat: Seat): void => {
    clear(seat, 'toQuiet');
    if (linePhaseOf(seat.presence) !== 'plain') return;
    seat.toQuiet = setTimeout(() => {
      if (seats.get(cwd) !== seat) return;
      publish(cwd, seat, { ...seat.presence, say: null, working: false });
    }, LINE_MS);
  };

  return {
    update(cwd, agent, change) {
      const held = seats.get(cwd);
      const before: OutsideAgentPresence = held?.presence ?? { agent, move: 0, target: null, parked: false, say: null, working: false, fit: 0 };
      const seat: Seat = held ?? { presence: before };
      if (held === undefined) seats.set(cwd, seat);
      const moved = change.nodeId !== undefined;
      if (moved) moves += 1;
      const next: OutsideAgentPresence = {
        agent: agent ?? before.agent,
        move: moved ? moves : before.move,
        target: moved
          ? { nodeId: change.nodeId!, ...(change.selector === undefined ? {} : { selector: change.selector }) }
          : change.selector !== undefined && before.target !== null
            ? { ...before.target, selector: change.selector }
            : before.target,
        parked: change.parked ?? (moved ? false : before.parked),
        ...lineAfter(before, change),
        fit: change.fit === true ? before.fit + 1 : before.fit,
      };
      publish(cwd, seat, next);
      if (writesLine(change)) armLine(cwd, seat);
      armQuiet(cwd, seat);
      return next;
    },
    noteCall(cwd) {
      const seat = seats.get(cwd);
      if (seat !== undefined) armQuiet(cwd, seat);
    },
    leave,
    presenceOf: (cwd) => seats.get(cwd)?.presence,
    hasCursor: (cwd) => (seats.get(cwd)?.presence.target ?? null) !== null,
    paths: () => [...seats.keys()],
    resend() {
      for (const [cwd, seat] of seats) emit(cwd, seat.presence);
    },
  };
}
