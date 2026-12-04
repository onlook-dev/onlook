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
  /** A cursor appeared; following starts if its tab is the one in front, nobody is followed, and the person has not stopped following there. */
  appeared: (seat: string, cwd: string) => void;
  /** The agent touched something in a Project: the followed one carries the person there, from its own tab only. */
  touched: (seat: string, cwd: string) => void;
  start: (seat: string, cwd: string, how: FollowStart) => void;
  /** The person stopped following. */
  stop: (why: string) => void;
  /** An agent session closed. */
  ended: (seat: string) => void;
  /** This agent's cursor left a Project. */
  left: (seat: string, cwd: string) => void;
  /** This agent brought a Project's tab to the front itself: the followed one takes following there. */
  carry: (seat: string, cwd: string) => void;
  /** The person brought another tab to the front themselves; checked once the switch has settled. */
  personSwitched: () => void;
}

/** The Project of the tab in front, unless Settings is open over it: a modal over the tab, which nothing should pull the person out of. */
export function frontProjectPath(tabs: { tabs: readonly { id: string; workspacePath?: string }[]; activeId?: string } | undefined, activeContentsId: number | undefined, settingsOver: (contentsId: number) => boolean): string | undefined {
  if (activeContentsId !== undefined && settingsOver(activeContentsId)) return undefined;
  return tabs?.tabs.find((tab) => tab.id === tabs.activeId)?.workspacePath;
}

const same = (a: string | undefined, b: string): boolean => a !== undefined && canonicalPath(a) === canonicalPath(b);

export function createFollow(deps: FollowDeps, later: (run: () => void) => void = queueMicrotask): Follow {
  let followed: { seat: string; cwd: string } | null = null;
  const stoppedIn = new Set<string>();
  const personStops = (why: string): void => {
    if (followed !== null) stoppedIn.add(canonicalPath(followed.cwd));
    set(null, why);
  };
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
      if (followed === null && same(deps.frontPath(), cwd) && !stoppedIn.has(canonicalPath(cwd))) set({ seat, cwd }, 'agent');
    },
    touched(seat, cwd) {
      if (followed === null || followed.seat !== seat) return;
      const front = deps.frontPath();
      if (!same(front, followed.cwd) && !same(front, cwd)) return;
      if (!same(front, cwd)) deps.reveal(cwd);
      set({ seat, cwd }, 'agent');
    },
    start(seat, cwd, how) {
      stoppedIn.delete(canonicalPath(cwd));
      set({ seat, cwd }, how);
    },
    stop: personStops,
    ended(seat) {
      if (followed?.seat === seat) set(null, 'ended');
    },
    left(seat, cwd) {
      if (followed?.seat === seat && same(cwd, followed.cwd)) set(null, 'left');
    },
    carry(seat, cwd) {
      if (followed?.seat === seat) set({ seat, cwd }, 'agent');
    },
    personSwitched() {
      later(() => {
        if (followed !== null && !watching()) personStops('tab');
      });
    },
  };
}
