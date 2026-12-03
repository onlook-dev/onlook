import type { OutsideAgentBand, OutsideAgentName } from '@studio/events';

export const QUIET_MS = 10_000;
export const SHOWN_MS = 10 * 60_000;

export interface ActivitySinks {
  band: (state: OutsideAgentBand | undefined) => void;
  tab: (cwd: string, isWorking: boolean) => void;
}

export interface Activity {
  /** A tool call started; the answer ends it. */
  began: (agent: OutsideAgentName | null, cwd?: string) => () => void;
  lastProject: () => string | undefined;
}

interface Stretch {
  running: number;
  toQuiet?: ReturnType<typeof setTimeout>;
}

export function createActivity(sinks: ActivitySinks): Activity {
  let shown: OutsideAgentBand | undefined;
  let lastProject: string | undefined;
  const window: Stretch = { running: 0 };
  let toGone: ReturnType<typeof setTimeout> | undefined;
  const projects = new Map<string, Stretch>();

  const show = (next: OutsideAgentBand | undefined): void => {
    if (next?.agent === shown?.agent && next?.isWorking === shown?.isWorking) return;
    shown = next;
    sinks.band(next);
  };

  const start = (stretch: Stretch): boolean => {
    if (stretch.toQuiet !== undefined) clearTimeout(stretch.toQuiet);
    stretch.toQuiet = undefined;
    stretch.running += 1;
    return stretch.running === 1;
  };

  const end = (stretch: Stretch, quiet: () => void): void => {
    stretch.running -= 1;
    if (stretch.running === 0) stretch.toQuiet = setTimeout(quiet, QUIET_MS);
  };

  return {
    began(agent, cwd) {
      if (toGone !== undefined) clearTimeout(toGone);
      toGone = undefined;
      start(window);
      show({ agent: agent ?? shown?.agent ?? null, isWorking: true });
      if (cwd !== undefined) {
        lastProject = cwd;
        const stretch = projects.get(cwd) ?? { running: 0 };
        projects.set(cwd, stretch);
        const wasQuiet = stretch.running === 0 && stretch.toQuiet === undefined;
        start(stretch);
        if (wasQuiet) sinks.tab(cwd, true);
      }
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        end(window, () => {
          window.toQuiet = undefined;
          if (shown !== undefined) show({ ...shown, isWorking: false });
          toGone = setTimeout(() => show(undefined), SHOWN_MS - QUIET_MS);
        });
        if (cwd === undefined) return;
        const stretch = projects.get(cwd);
        if (stretch === undefined) return;
        end(stretch, () => {
          projects.delete(cwd);
          sinks.tab(cwd, false);
        });
      };
    },
    lastProject: () => lastProject,
  };
}
