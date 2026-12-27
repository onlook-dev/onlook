/**
 * One launch's answer to a GPU process that stops itself before anything has painted (ONL-3632).
 *
 * watching     the screen has not filled yet; a GPU crash counts and can still escalate
 * settled      the screen filled, or the boot run ended: this launch escalates no further
 * escalating   a relaunch with hardware acceleration off is armed, and nothing takes it back
 * exhausted    escalation is unavailable or spent, so the renderer-gone dead end is the answer
 * cancelled    the launch was torn down before any of the above
 */
export type GpuRecoveryPhase = 'watching' | 'settled' | 'escalating' | 'exhausted' | 'cancelled';

export type EscalationTrigger = 'gpu_crash_repeated' | 'tab_recovery_exhausted';

export interface GpuRecoveryPort {
  /** Persists "hardware acceleration off for this machine" and answers whether the next launch will read it back: a relaunch armed over a failed write is the crash loop. */
  rememberSoftware(): boolean;
  relaunch(detail: { trigger: EscalationTrigger; gpuCrashes: number }): void;
  deadEnd(detail: { gpuCrashes: number }): void;
}

export interface GpuRecovery {
  readonly phase: GpuRecoveryPhase;
  readonly gpuCrashes: number;
  gpuCrashed(): void;
  launchSettled(): void;
  tabRecoveryExhausted(): void;
  cancelled(): void;
}

export function createGpuRecovery(canEscalate: boolean, port: GpuRecoveryPort): GpuRecovery {
  let phase: GpuRecoveryPhase = 'watching';
  let gpuCrashes = 0;

  const exhaust = (): void => {
    phase = 'exhausted';
    if (gpuCrashes > 0) port.deadEnd({ gpuCrashes });
  };

  const escalate = (trigger: EscalationTrigger): void => {
    if (!canEscalate || !port.rememberSoftware()) {
      exhaust();
      return;
    }
    phase = 'escalating';
    port.relaunch({ trigger, gpuCrashes });
  };

  return {
    get phase(): GpuRecoveryPhase { return phase; },
    get gpuCrashes(): number { return gpuCrashes; },

    gpuCrashed(): void {
      // Counted in every phase but the two that are over: how often the GPU stopped is this launch's fact either way.
      if (phase === 'escalating' || phase === 'cancelled') return;
      gpuCrashes += 1;
      // The second crash with nothing painted yet: the tab's own reload is spent or about to be.
      if (phase === 'watching' && gpuCrashes >= 2) escalate('gpu_crash_repeated');
    },

    launchSettled(): void {
      if (phase !== 'watching') return;
      phase = 'settled';
    },

    tabRecoveryExhausted(): void {
      if (phase !== 'watching' && phase !== 'settled') return;
      // Only before the screen filled: relaunching the app under a tab that died hours into the session would take the session with it.
      if (phase === 'watching' && gpuCrashes > 0) {
        escalate('tab_recovery_exhausted');
        return;
      }
      exhaust();
    },

    cancelled(): void {
      // Not from `escalating`: the relaunch asks for this quit, and taking it back would leave the launch on the dead tab.
      if (phase === 'escalating' || phase === 'cancelled') return;
      phase = 'cancelled';
    },
  };
}
