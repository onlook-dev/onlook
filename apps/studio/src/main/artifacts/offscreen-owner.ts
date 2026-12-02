export interface OffscreenResource {
  destroy(): void;
  isDestroyed(): boolean;
}

export function createOffscreenOwner<Resource extends OffscreenResource>(create: (key: string) => Resource, idleMs = 30_000) {
  type State = { phase: 'torn-down' } | { phase: 'idle'; key: string; resource: Resource; timer: ReturnType<typeof setTimeout> } | { phase: 'busy'; key: string; resource: Resource; id: number };
  let state: State = { phase: 'torn-down' };
  let nextId = 0;
  const destroy = (): void => {
    const previous = state;
    state = { phase: 'torn-down' };
    if (previous.phase === 'torn-down') return;
    if (previous.phase === 'idle') clearTimeout(previous.timer);
    if (!previous.resource.isDestroyed()) previous.resource.destroy();
  };
  return {
    phase: () => state.phase,
    destroy,
    acquire(key: string) {
      if (state.phase === 'busy') throw new Error('offscreen renderer already busy');
      if (state.phase === 'idle' && (state.key !== key || state.resource.isDestroyed())) destroy();
      if (state.phase === 'idle') clearTimeout(state.timer);
      const resource = state.phase === 'idle' ? state.resource : create(key);
      const owner = { phase: 'busy' as const, key, resource, id: ++nextId };
      state = owner;
      return {
        resource,
        active: () => state === owner && !resource.isDestroyed(),
        release(healthy: boolean) {
          if (state !== owner) return;
          if (!healthy || resource.isDestroyed()) { destroy(); return; }
          const idle = { phase: 'idle' as const, key, resource, timer: setTimeout(() => { if (state === idle) destroy(); }, idleMs) };
          idle.timer.unref?.();
          state = idle;
        },
      };
    },
  };
}
