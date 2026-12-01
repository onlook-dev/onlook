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
