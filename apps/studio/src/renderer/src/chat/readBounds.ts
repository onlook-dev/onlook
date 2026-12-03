interface Clock {
  delay: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clear: (id: ReturnType<typeof setTimeout>) => void;
}

interface ReadBounds {
  /** Ignored for a read already armed, so a shared read is bounded once. */
  arm: (id: number, release: () => void) => void;
  settle: (id: number) => void;
  dispose: () => void;
}

/** Rows wait behind a transcript read, so one that is never answered must still release them (ONL-3440). */
export function readBounds(clock: Clock, boundMs: number): ReadBounds {
  const armed = new Map<number, ReturnType<typeof setTimeout>>();
  const settle = (id: number): void => {
    const bound = armed.get(id);
    if (bound === undefined) return;
    clock.clear(bound);
    armed.delete(id);
  };
  return {
    arm(id, release) {
      if (armed.has(id)) return;
      armed.set(id, clock.delay(() => {
        armed.delete(id);
        release();
      }, boundMs));
    },
    settle,
    dispose() {
      for (const bound of armed.values()) clock.clear(bound);
      armed.clear();
    },
  };
}
