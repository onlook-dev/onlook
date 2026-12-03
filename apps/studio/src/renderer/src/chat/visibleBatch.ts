interface Clock {
  hidden: () => boolean;
  request: (callback: () => void) => number;
  cancel: (id: number) => void;
  delay: (callback: () => void) => ReturnType<typeof setTimeout>;
  clear: (id: ReturnType<typeof setTimeout>) => void;
}

type Phase =
  | { kind: 'idle' | 'hidden' | 'disposed' }
  | { kind: 'scheduled'; revision: number; frame: number; timer: ReturnType<typeof setTimeout> };

export function visibleBatch(clock: Clock, flush: () => void): {
  schedule: () => void;
  visibilityChanged: () => void;
  dispose: () => void;
} {
  let phase: Phase = { kind: clock.hidden() ? 'hidden' : 'idle' };
  let revision = 0;
  let pending = false;
  const cancel = (): void => {
    if (phase.kind !== 'scheduled') return;
    clock.cancel(phase.frame);
    clock.clear(phase.timer);
  };
  const schedule = (): void => {
    if (phase.kind === 'disposed') return;
    pending = true;
    if (clock.hidden()) { cancel(); phase = { kind: 'hidden' }; return; }
    if (phase.kind === 'scheduled') return;
    const owner = ++revision;
    const run = (): void => {
      if (phase.kind !== 'scheduled' || phase.revision !== owner) return;
      cancel();
      phase = { kind: clock.hidden() ? 'hidden' : 'idle' };
      if (phase.kind === 'hidden') return;
      pending = false;
      flush();
    };
    phase = { kind: 'scheduled', revision: owner, frame: clock.request(run), timer: clock.delay(run) };
  };
  return {
    schedule,
    visibilityChanged() {
      if (phase.kind === 'disposed') return;
      cancel();
      phase = { kind: clock.hidden() ? 'hidden' : 'idle' };
      if (pending && phase.kind === 'idle') schedule();
    },
    dispose() { cancel(); phase = { kind: 'disposed' }; pending = false; },
  };
}
