interface WriteRun {
  controller: AbortController;
  done: Promise<void>;
}

type WriteState<T> =
  | { phase: 'idle' }
  | { phase: 'writing'; run: WriteRun }
  | { phase: 'pending'; run: WriteRun; value: T };

export function createLatestWriter<T>(
  write: (value: T, signal: AbortSignal) => Promise<void>,
  merge: (before: T, next: T) => T = (_before, next) => next,
) {
  let state: WriteState<T> = { phase: 'idle' };

  async function drain(run: WriteRun): Promise<void> {
    let failure: unknown;
    try {
      while (state.phase === 'pending' && state.run === run) {
        run.controller.signal.throwIfAborted();
        const value = state.value;
        state = { phase: 'writing', run };
        try {
          await write(value, run.controller.signal);
        } catch (error) {
          failure = error;
        }
      }
      run.controller.signal.throwIfAborted();
      if (failure !== undefined) throw failure;
    } finally {
      if (state.phase !== 'idle' && state.run === run) state = { phase: 'idle' };
    }
  }

  return {
    phase: () => state.phase,
    enqueue(value: T): Promise<void> {
      if (state.phase !== 'idle') {
        const run = state.run;
        state = { phase: 'pending', run, value: state.phase === 'pending' ? merge(state.value, value) : value };
        return run.done;
      }
      const run: WriteRun = { controller: new AbortController(), done: Promise.resolve() };
      state = { phase: 'pending', run, value };
      run.done = Promise.resolve().then(() => drain(run));
      return run.done;
    },
    flush: (): Promise<void> => state.phase === 'idle' ? Promise.resolve() : state.run.done,
    cancel(): void {
      if (state.phase === 'idle') return;
      state.run.controller.abort();
    },
  };
}
