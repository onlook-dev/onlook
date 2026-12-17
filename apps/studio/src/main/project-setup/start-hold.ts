import type { ClaudeSetupState, CodexSetupStatus, HarnessId, ProjectSetupSnapshot, StartHold, StudioEvent } from '@studio/events';
import { projectKey } from '../project/key.js';

export type HeldStart = Pick<StartHold, 'harness' | 'reason'>;

function holdReason(code: string | undefined): StartHold['reason'] | null {
  if (code === 'unauthenticated') return 'signed-out';
  return code === 'cli_missing' ? 'not-installed' : null;
}

const USABLE: Record<HarnessId, string> = { claude: 'signed-in', codex: 'ready' };
const SETTLED: Record<HarnessId, ReadonlySet<string>> = {
  claude: new Set<ClaudeSetupState['status']>(['signed-in', 'signed-out', 'failed', 'verification-failed']),
  codex: new Set<CodexSetupStatus>(['ready', 'signed-out', 'failed', 'broken', 'unsupported', 'outdated']),
};

/** Undefined while a check, a sign-in or a download is under way. */
export function setupUsable(harness: HarnessId, status: string): boolean | undefined {
  return SETTLED[harness].has(status) ? status === USABLE[harness] : undefined;
}

/** A turn id restarts at each session's first turn, so a turn is known by both. */
const turnOf = (event: { sessionId: string; turnId: string }): string => `${event.sessionId}\n${event.turnId}`;

/** Set only by what the Project's start turn showed; a usable setup verdict or a new start lets go of it (ONL-3732). */
export function createStartHolds(deps: { isWsl(cwd: string): boolean }) {
  const held = new Map<string, HeldStart>();
  const sending = new Set<string>();
  const startTurns = new Map<string, string>();
  const lastTurns = new Map<string, string>();
  const listeners = new Set<() => void>();
  const tell = (): void => {
    for (const listener of [...listeners]) listener();
  };
  return {
    /** Called while the start prompt is sent; the returned function ends the send, so only that prompt's turn counts. */
    beginStart(cwd: string): () => void {
      const key = projectKey(cwd);
      sending.add(key);
      return () => {
        sending.delete(key);
      };
    },
    observe(cwd: string, harness: HarnessId, event: StudioEvent): void {
      const key = projectKey(cwd);
      if (event.type === 'message.user') {
        lastTurns.set(key, turnOf(event));
        if (!sending.has(key)) return;
        startTurns.set(key, turnOf(event));
        if (held.delete(key)) tell();
        return;
      }
      if (event.type === 'session.error') {
        const reason = holdReason(event.code);
        const startTurn = startTurns.get(key);
        if (reason === null || startTurn === undefined || startTurn !== lastTurns.get(key) || deps.isWsl(cwd)) return;
        held.set(key, { harness, reason });
        tell();
        return;
      }
      if (event.type !== 'turn.ended' || event.isError === true) return;
      if (turnOf(event) === startTurns.get(key)) startTurns.delete(key);
      if (event.stopReason !== 'interrupted' && held.delete(key)) tell();
    },
    setupSettled(harness: HarnessId, isUsable: boolean): void {
      if (!isUsable) return;
      let released = false;
      for (const [key, hold] of held) {
        if (hold.harness !== harness) continue;
        held.delete(key);
        released = true;
      }
      if (released) tell();
    },
    read(cwd: string, harness: HarnessId): HeldStart | null {
      const hold = held.get(projectKey(cwd));
      return hold === undefined || hold.harness !== harness ? null : hold;
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** Only where a Start asks the Project's own agent: a saved setup, Onlook's starter and a folder shown in place start without it. */
export function shownHold(facts: { hasSavedSetup: boolean; isStarterServed: boolean; isShownInPlace: boolean }, hold: () => StartHold | null): StartHold | null {
  return facts.hasSavedSetup || facts.isStarterServed || facts.isShownInPlace ? null : hold();
}

/** The hold is main's to decide: it rides the snapshot only on its way to a Project's views, never into the agent's setup tools (ONL-3732). */
export function createStartHoldRoute(deps: {
  hold(cwd: string, snapshot: ProjectSetupSnapshot): StartHold | null;
  send(cwd: string, snapshot: ProjectSetupSnapshot): void;
  open(): Iterable<string>;
  read(cwd: string): ProjectSetupSnapshot | undefined;
}) {
  const told = new Map<string, string>();
  const dress = (cwd: string, snapshot: ProjectSetupSnapshot): ProjectSetupSnapshot => {
    const startHold = deps.hold(cwd, snapshot);
    told.set(projectKey(cwd), JSON.stringify(startHold));
    return { ...snapshot, startHold };
  };
  const changed = (cwd: string, snapshot: ProjectSetupSnapshot): void => deps.send(cwd, dress(cwd, snapshot));
  return {
    dress,
    changed,
    factsChanged(): void {
      for (const cwd of deps.open()) {
        const snapshot = deps.read(cwd);
        if (snapshot === undefined) continue;
        if (JSON.stringify(deps.hold(cwd, snapshot)) !== told.get(projectKey(cwd))) changed(cwd, snapshot);
      }
    },
  };
}
