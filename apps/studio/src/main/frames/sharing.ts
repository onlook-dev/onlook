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

const POLL_MS = 250;

interface SharingWatcher {
  readonly check: () => void;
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
  // A snapshot: a check that registers or releases a watcher must not extend this pass.
  for (const watcher of [...watchers]) {
    if (watcher.released) continue;
    try {
      watcher.check();
    } catch {
      // One renderer nobody can judge must not cost every other renderer its check (ONL-3455).
    }
  }
  arm();
}

export function watchRendererSharing(check: () => void): () => void {
  const watcher: SharingWatcher = { check, released: false };
  watchers.add(watcher);
  if (phase === 'stopped') arm();
  return () => {
    if (watcher.released) return;
    watcher.released = true;
    watchers.delete(watcher);
    if (watchers.size === 0 && phase === 'waiting') arm();
  };
}

function joinsProcess(other: SharingContents, pid: number, own: ReadonlySet<number>): boolean {
  try {
    if (other.isDestroyed()) return false;
    return other.mainFrame.framesInSubtree.some((frame) =>
      !frame.detached && !own.has(frame.frameTreeNodeId) && frame.osProcessId === pid);
  } catch {
    // A disposed frame tree holds no renderer, so it is no evidence of sharing: reading it as
    // shared woke every paused Frame at once when one Frame was deleted (ONL-3455).
    return false;
  }
}

/** A renderer this cannot judge for itself is one it must not leave paused. */
export function rendererIsolated(subject: SharingSubject, all: () => readonly SharingContents[]): boolean {
  try {
    const pid = subject.getOSProcessId();
    if (pid <= 0) return false;
    const own = new Set(subject.mainFrame.framesInSubtree.map((frame) => frame.frameTreeNodeId));
    return !all().some((other) => other !== subject && joinsProcess(other, pid, own));
  } catch {
    return false;
  }
}
