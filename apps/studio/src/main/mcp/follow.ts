import { canonicalPath } from '../lib/canonical-path.js';

type FollowStart = 'agent' | 'pill' | 'band';

export interface FollowDeps {
  /** The Project path of the tab in front, or undefined for Home, Settings or a draft. */
  frontPath: () => string | undefined;
  /** Brings a Project's tab to the front inside Onlook; the window stays where it is. */
  reveal: (cwd: string) => void;
  /** Following changed: every cursor is sent again with what it now means. */
  changed: (why: string) => void;
}

export interface Follow {
  /** A seat is one agent session's cursor. */
  isFollowing: (seat: string, cwd: string) => boolean;
  /** Whether this Project shows the followed agent's cursor with following on. */
  isFollowingIn: (cwd: string) => boolean;
  /** Whether this agent may bring a tab to the front: only the followed one, while the person watches its tab. */
  mayFront: (seat: string) => boolean;
  /** A cursor appeared; following starts if its tab is the one in front and nobody is followed. */
  appeared: (seat: string, cwd: string) => void;
  /** The agent touched something in a Project: the followed one carries the person there, from its own tab only. */
  touched: (seat: string, cwd: string) => void;
  start: (seat: string, cwd: string, how: FollowStart) => void;
  stop: (why: string) => void;
  /** The person brought another tab to the front themselves; checked once the switch has settled. */
  personSwitched: () => void;
}

const same = (a: string | undefined, b: string): boolean => a !== undefined && canonicalPath(a) === canonicalPath(b);

export function createFollow(deps: FollowDeps, later: (run: () => void) => void = queueMicrotask): Follow {
  let followed: { seat: string; cwd: string } | null = null;
  const watching = (): boolean => followed !== null && same(deps.frontPath(), followed.cwd);
  const set = (next: { seat: string; cwd: string } | null, why: string): void => {
    const unchanged = next === null ? followed === null : followed !== null && followed.seat === next.seat && same(next.cwd, followed.cwd);
    if (unchanged) return;
    followed = next;
    deps.changed(why);
  };
  return {
    isFollowing: (seat, cwd) => followed !== null && followed.seat === seat && same(cwd, followed.cwd),
    isFollowingIn: (cwd) => followed !== null && same(cwd, followed.cwd),
    mayFront: (seat) => followed?.seat === seat && watching(),
    appeared(seat, cwd) {
      if (followed === null && same(deps.frontPath(), cwd)) set({ seat, cwd }, 'agent');
    },
    touched(seat, cwd) {
      if (followed === null || followed.seat !== seat) return;
      const front = deps.frontPath();
      if (!same(front, followed.cwd) && !same(front, cwd)) return;
      if (!same(front, cwd)) deps.reveal(cwd);
      set({ seat, cwd }, 'agent');
    },
    start: (seat, cwd, how) => set({ seat, cwd }, how),
    stop: (why) => set(null, why),
    personSwitched() {
      later(() => {
        if (followed !== null && !watching()) set(null, 'tab');
      });
    },
  };
}
