interface SharingFrame {
  readonly detached: boolean;
  readonly frameTreeNodeId: number;
  readonly osProcessId: number;
}

export interface SharingContents {
  isDestroyed(): boolean;
  readonly mainFrame: { readonly framesInSubtree: readonly SharingFrame[] };
}

export interface SharingSubject extends SharingContents {
  getOSProcessId(): number;
}

/** One function identity per guest list, so every subject keyed to a list shares one reading of it (ONL-3455). */
export type GuestList = () => readonly SharingContents[];

const POLL_MS = 250;

interface SharingWatcher {
  readonly check: (survey: SharingSurvey) => void;
  readonly guests: GuestList;
  released: boolean;
}

const watchers = new Set<SharingWatcher>();
let phase: 'stopped' | 'waiting' | 'checking' = 'stopped';
let timer: ReturnType<typeof setTimeout> | undefined;

function arm(): void {
  if (timer !== undefined) clearTimeout(timer);
  timer = undefined;
  if (watchers.size === 0) {
    phase = 'stopped';
    return;
  }
  phase = 'waiting';
  timer = setTimeout(pass, POLL_MS);
  timer.unref();
}

/** Re-armed after each pass, never on a fixed interval: a pass slower than its own period would re-enter back to back and starve the loop (ONL-3455). */
function pass(): void {
  timer = undefined;
  phase = 'checking';
  // Nothing yields inside a pass, so every watcher on one guest list judges against one reading of it (ONL-3455).
  const surveyOf = sharingSurveys();
  // A snapshot: a check that registers or releases a watcher must not extend this pass.
  for (const watcher of [...watchers]) {
    if (watcher.released) continue;
    try {
      watcher.check(surveyOf(watcher.guests));
    } catch {
      // One renderer nobody can judge must not cost every other renderer its check (ONL-3455).
    }
  }
  arm();
}

export function watchRendererSharing(check: (survey: SharingSurvey) => void, guests: GuestList): () => void {
  const watcher: SharingWatcher = { check, guests, released: false };
  watchers.add(watcher);
  if (phase === 'stopped') arm();
  return () => {
    if (watcher.released) return;
    watcher.released = true;
    watchers.delete(watcher);
    if (watchers.size === 0 && phase === 'waiting') arm();
  };
}

function joinsProcess(frames: readonly SharingFrame[] | undefined, pid: number, own: ReadonlySet<number>): boolean {
  // A tree nobody can read holds no renderer, so it is no evidence of sharing (ONL-3455).
  if (frames === undefined) return false;
  return frames.some((frame) => {
    try {
      return !frame.detached && !own.has(frame.frameTreeNodeId) && frame.osProcessId === pid;
    } catch {
      // A record whose frame went away mid-read is no evidence either, and must not end the walk (ONL-3455).
      return false;
    }
  });
}

/** One reading of every renderer, so judging N subjects walks each frame tree once rather than N times (ONL-3455). */
export interface SharingSurvey {
  isolated(subject: SharingSubject): boolean;
}

export function surveyRenderers(all: GuestList): SharingSurvey {
  const everyContents = all();
  const trees = new Map<SharingContents, readonly SharingFrame[] | undefined>();
  const framesOf = (contents: SharingContents): readonly SharingFrame[] | undefined => {
    if (trees.has(contents)) return trees.get(contents);
    let frames: readonly SharingFrame[] | undefined;
    try {
      frames = contents.isDestroyed() ? undefined : contents.mainFrame.framesInSubtree;
    } catch {
      frames = undefined;
    }
    trees.set(contents, frames);
    return frames;
  };
  return {
    // A renderer this cannot judge for itself is one it must not leave paused, unlike another's above.
    isolated(subject) {
      let pid: number;
      let own: ReadonlySet<number>;
      try {
        pid = subject.getOSProcessId();
        const frames = framesOf(subject);
        if (frames === undefined) return false;
        own = new Set(frames.map((frame) => frame.frameTreeNodeId));
      } catch {
        return false;
      }
      if (pid <= 0) return false;
      return !everyContents.some((other) => other !== subject && joinsProcess(framesOf(other), pid, own));
    },
  };
}

/** Hands out the surveys of one pass or sweep; sharing one across both sweeps keeps them to a single reading. */
export type SurveySource = (guests: GuestList) => SharingSurvey;

/** One survey per distinct guest list, built on first use. */
export function sharingSurveys(): SurveySource {
  const surveys = new Map<GuestList, SharingSurvey>();
  return (guests) => {
    const taken = surveys.get(guests);
    if (taken !== undefined) return taken;
    const survey = surveyRenderers(guests);
    surveys.set(guests, survey);
    return survey;
  };
}

/** One subject judged against one guest list; a sweep or a poll pass hands in its own survey of that list (ONL-3455). */
export interface RendererSharing {
  readonly guests: GuestList;
  isolated(survey?: SharingSurvey): boolean;
}

export function rendererSharing(subject: SharingSubject, guests: GuestList): RendererSharing {
  return { guests, isolated: (survey) => (survey ?? surveyRenderers(guests)).isolated(subject) };
}
