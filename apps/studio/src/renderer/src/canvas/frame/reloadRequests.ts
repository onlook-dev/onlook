type Listener = (frameIds: ReadonlySet<string>) => void;

const listeners = new Set<Listener>();

export function onFrameReloadRequest(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function requestFrameReload(frameIds: readonly string[]): void {
  const ids = new Set(frameIds);
  for (const listener of listeners) listener(ids);
}

const pending = new Set<string>();
let pendingTimer: ReturnType<typeof setTimeout> | undefined;

/** Presses inside one wait reload each Frame once, when the wait ends. */
export function scheduleFrameReload(frameIds: readonly string[], afterMs: number): void {
  for (const id of frameIds) pending.add(id);
  clearTimeout(pendingTimer);
  pendingTimer = setTimeout(() => {
    const ids = [...pending];
    pending.clear();
    requestFrameReload(ids);
  }, afterMs);
}
