import { portHeldByOtherProject, projectClaimsPage } from '../server/book.js';

const captures = new WeakMap<Electron.WebContents, { id: string; worktreePath: string; signal: AbortSignal }>();

export function registerFrameCapture(contents: Electron.WebContents, owner: { id: string; worktreePath: string; signal: AbortSignal }): () => void {
  captures.set(contents, owner);
  return () => { if (captures.get(contents) === owner) captures.delete(contents); };
}

export function frameCaptureAllows(contents: Electron.WebContents, url: string): boolean {
  const owner = captures.get(contents);
  if (!owner || owner.signal.aborted || contents.isDestroyed()) return false;
  try {
    const protocol = new URL(url).protocol;
    return (protocol === 'http:' || protocol === 'https:') && (!projectClaimsPage(owner.worktreePath, url) || !portHeldByOtherProject(owner.worktreePath, url));
  } catch { return false; }
}
