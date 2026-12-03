interface SharingFrame {
  readonly detached: boolean;
  readonly frameTreeNodeId: number;
  readonly osProcessId: number;
}

interface SharingContents {
  isDestroyed(): boolean;
  getOSProcessId(): number;
  readonly mainFrame: { readonly framesInSubtree: readonly SharingFrame[] };
}

export interface SharingSubject extends SharingContents {
  getOSProcessId(): number;
}

export type GuestList = () => readonly SharingContents[];
type Ownership = 'subtree' | 'contents';

interface SharingWatcher {
  readonly check: (survey: SharingSurvey) => void;
  readonly guests: GuestList;
  phase: 'watching' | 'released';
}

const watchers = new Set<SharingWatcher>();

export function checkRendererSharing(surveyOf: SurveySource = sharingSurveys()): void {
  const unavailable = new Set<GuestList>();
  for (const watcher of [...watchers]) {
    if (watcher.phase === 'released') continue;
    let survey: SharingSurvey;
    try {
      survey = unavailable.has(watcher.guests) ? { isolated: () => false } : surveyOf(watcher.guests);
    } catch {
      unavailable.add(watcher.guests);
      survey = { isolated: () => false };
    }
    try {
      watcher.check(survey);
    } catch {}
  }
}

export function watchRendererSharing(check: (survey: SharingSurvey) => void, guests: GuestList): () => void {
  const watcher: SharingWatcher = { check, guests, phase: 'watching' };
  watchers.add(watcher);
  return () => {
    watcher.phase = 'released';
    watchers.delete(watcher);
  };
}

export interface SharingSurvey {
  isolated(subject: SharingSubject, ownership?: Ownership): boolean;
}

export function surveyRenderers(all: GuestList): SharingSurvey {
  const contentsList = all();
  const byProcess = new Map<number, Set<number>>();
  const byContents = new Map<SharingContents, Set<number> | undefined>();
  const ownersByProcess = new Map<number, Set<SharingContents>>();
  for (const contents of contentsList) {
    let owned: Set<number> | undefined = new Set();
    try {
      if (contents.isDestroyed()) {
        byContents.set(contents, undefined);
        continue;
      }
      for (const frame of contents.mainFrame.framesInSubtree) {
        try {
          if (frame.detached) continue;
          const id = frame.frameTreeNodeId;
          const pid = frame.osProcessId;
          owned?.add(id);
          const frames = byProcess.get(pid) ?? new Set<number>();
          frames.add(id);
          byProcess.set(pid, frames);
        } catch {
          owned = undefined;
        }
      }
    } catch {
      owned = undefined;
    }
    byContents.set(contents, owned);
    try {
      const pid = contents.getOSProcessId();
      const owners = ownersByProcess.get(pid) ?? new Set<SharingContents>();
      owners.add(contents);
      ownersByProcess.set(pid, owners);
    } catch {}
  }
  return {
    isolated(subject, ownership = 'subtree') {
      try {
        if (subject.isDestroyed()) return false;
        const pid = subject.getOSProcessId();
        const own = byContents.get(subject);
        const frames = byProcess.get(pid);
        if (pid <= 0 || own === undefined || frames === undefined) return false;
        for (const id of frames) if (!own.has(id)) return false;
        if (ownership === 'contents') {
          const owners = ownersByProcess.get(pid);
          return owners?.size === 1 && owners.has(subject);
        }
        return true;
      } catch {
        return false;
      }
    },
  };
}

export type SurveySource = (guests: GuestList) => SharingSurvey;

export function sharingSurveys(): SurveySource {
  const surveys = new Map<GuestList, SharingSurvey>();
  return guests => {
    let survey = surveys.get(guests);
    if (survey === undefined) {
      survey = surveyRenderers(guests);
      surveys.set(guests, survey);
    }
    return survey;
  };
}

export interface RendererSharing {
  readonly guests: GuestList;
  isolated(survey?: SharingSurvey): boolean;
}

export function rendererSharing(subject: SharingSubject, guests: GuestList, ownership: Ownership = 'subtree'): RendererSharing {
  return {
    guests,
    isolated(survey) {
      try {
        return (survey ?? surveyRenderers(guests)).isolated(subject, ownership);
      } catch {
        return false;
      }
    },
  };
}
