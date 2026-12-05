export const QUIET_MS = 10_000;

export interface Activity {
  /** A tool call naming this Project started; the answer ends it. */
  began: (cwd: string) => () => void;
}

interface Stretch {
  running: number;
  toQuiet?: ReturnType<typeof setTimeout>;
}

export function createActivity(tab: (cwd: string, isWorking: boolean) => void): Activity {
  const projects = new Map<string, Stretch>();
  return {
    began(cwd) {
      const stretch = projects.get(cwd) ?? { running: 0 };
      projects.set(cwd, stretch);
      const wasQuiet = stretch.running === 0 && stretch.toQuiet === undefined;
      if (stretch.toQuiet !== undefined) clearTimeout(stretch.toQuiet);
      stretch.toQuiet = undefined;
      stretch.running += 1;
      if (wasQuiet) tab(cwd, true);
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        stretch.running -= 1;
        if (stretch.running > 0) return;
        stretch.toQuiet = setTimeout(() => {
          projects.delete(cwd);
          tab(cwd, false);
        }, QUIET_MS);
      };
    },
  };
}
