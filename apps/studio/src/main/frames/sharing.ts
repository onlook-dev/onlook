import electron, { type WebContents } from 'electron';

type ContentsSource = () => WebContents[];
type ProcessFrames = { byProcess: Map<number, Set<number>>; byContents: Map<WebContents, Set<number>>; ownersByProcess: Map<number, Set<WebContents>> };

export const allFrameContents: ContentsSource = () => electron.webContents.getAllWebContents();

function processFrames(source: ContentsSource): ProcessFrames | undefined {
  const byProcess = new Map<number, Set<number>>();
  const byContents = new Map<WebContents, Set<number>>();
  const ownersByProcess = new Map<number, Set<WebContents>>();
  try {
    for (const contents of source()) {
      if (contents.isDestroyed()) continue;
      const owned = new Set<number>();
      for (const frame of contents.mainFrame.framesInSubtree) {
        if (frame.detached) continue;
        owned.add(frame.frameTreeNodeId);
        const frames = byProcess.get(frame.osProcessId) ?? new Set<number>();
        frames.add(frame.frameTreeNodeId);
        byProcess.set(frame.osProcessId, frames);
        const owners = ownersByProcess.get(frame.osProcessId) ?? new Set<WebContents>();
        owners.add(contents);
        ownersByProcess.set(frame.osProcessId, owners);
      }
      byContents.set(contents, owned);
    }
    return { byProcess, byContents, ownersByProcess };
  } catch {
    return undefined;
  }
}

export class RendererSharingSnapshot {
  private readonly sources = new Map<ContentsSource, ProcessFrames | undefined>();

  isolated(guest: WebContents, source: ContentsSource = allFrameContents, ownership: 'subtree' | 'contents' = 'subtree'): boolean {
    if (!this.sources.has(source)) this.sources.set(source, processFrames(source));
    const frames = this.sources.get(source);
    try {
      if (guest.isDestroyed() || frames === undefined) return false;
      const pid = guest.getOSProcessId();
      const owned = frames.byContents.get(guest);
      const sharing = frames.byProcess.get(pid);
      if (pid <= 0 || owned === undefined || sharing === undefined) return false;
      if (ownership === 'contents') {
        const owners = frames.ownersByProcess.get(pid);
        return owners?.size === 1 && owners.has(guest);
      }
      for (const id of sharing) if (!owned.has(id)) return false;
      return true;
    } catch {
      return false;
    }
  }
}

const checks = new Set<{ check: (snapshot: RendererSharingSnapshot) => void }>();

export function checkRendererSharing(): void {
  const snapshot = new RendererSharingSnapshot();
  for (const watcher of checks) watcher.check(snapshot);
}

export function watchRendererSharing(check: (snapshot: RendererSharingSnapshot) => void): () => void {
  const watcher = { check };
  checks.add(watcher);
  return () => {
    checks.delete(watcher);
  };
}
