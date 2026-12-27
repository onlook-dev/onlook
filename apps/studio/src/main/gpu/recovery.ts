/** One launch's answer to a GPU process that stops itself before anything has painted (ONL-3632). */
type GpuRecoveryPhase = 'watching' | 'settled' | 'escalating' | 'cancelled';

export type EscalationTrigger = 'gpu_crash_repeated' | 'tab_recovery_exhausted';

export interface GpuRecoveryPort {
  /** Persists "hardware acceleration off for this machine" and answers whether the next launch will read it back. */
  rememberSoftware(): boolean;
  relaunch(detail: { trigger: EscalationTrigger; gpuCrashes: number }): void;
  deadEnd(detail: { gpuCrashes: number }): void;
}

export interface GpuRecovery {
  readonly phase: GpuRecoveryPhase;
  readonly gpuCrashes: number;
  gpuCrashed(): void;
  launchPainted(): void;
  tabRecoveryExhausted(reloadsSpent: boolean): void;
  launchCancelled(): void;
}

export function createGpuRecovery(escalationAvailable: boolean, port: GpuRecoveryPort): GpuRecovery {
  let phase: GpuRecoveryPhase = 'watching';
  let gpuCrashes = 0;
  // A capability, not a phase: it says what this launch may still do, while the phase says where it is. One failed attempt spends it.
  let canEscalate = escalationAvailable;

  const escalate = (trigger: EscalationTrigger): boolean => {
    if (!canEscalate) return false;
    if (!port.rememberSoftware()) {
      // Relaunching over a failed write is the crash loop: the next launch would start on hardware and escalate again.
      canEscalate = false;
      return false;
    }
    phase = 'escalating';
    port.relaunch({ trigger, gpuCrashes });
    return true;
  };

  return {
    get phase(): GpuRecoveryPhase { return phase; },
    get gpuCrashes(): number { return gpuCrashes; },

    gpuCrashed(): void {
      if (phase === 'escalating' || phase === 'cancelled') return;
      gpuCrashes += 1;
      // The second crash with nothing painted yet: the Tab's own reload is spent or about to be.
      if (phase === 'watching' && gpuCrashes >= 2) escalate('gpu_crash_repeated');
    },

    launchPainted(): void {
      if (phase !== 'watching') return;
      phase = 'settled';
    },

    tabRecoveryExhausted(reloadsSpent: boolean): void {
      if (phase === 'escalating' || phase === 'cancelled') return;
      // Only before anything painted, and only once the Tab's own reloads are spent: a Tab that never reloaded has not
      // shown the GPU to be the problem, and relaunching under a Tab that died hours in would take the session with it.
      if (phase === 'watching' && gpuCrashes > 0 && reloadsSpent && escalate('tab_recovery_exhausted')) return;
      // Nothing to say about a Tab that gave up without a GPU crash: that dead end is already its own event.
      if (gpuCrashes > 0) port.deadEnd({ gpuCrashes });
    },

    launchCancelled(): void {
      // Not from `escalating`: the relaunch asks for this quit, and taking it back would leave the launch on the dead Tab.
      if (phase === 'escalating' || phase === 'cancelled') return;
      phase = 'cancelled';
    },
  };
}
