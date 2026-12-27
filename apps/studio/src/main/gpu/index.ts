import electron from 'electron';
import { log } from '../log/index.js';
import { captureDurable } from '../telemetry/index.js';
import { decideAcceleration, readStoredAcceleration, rememberSoftwareAcceleration, type AccelerationMode } from './acceleration.js';
import { createGpuRecovery, type EscalationTrigger, type GpuRecovery } from './recovery.js';

const logger = log('gpu');

let launch: GpuRecovery | undefined;

/**
 * Called at module scope between the `userData` pin and `whenReady`: above the pin `stateRoot()` resolves against
 * Electron's own default directory, and `disableHardwareAcceleration` does nothing once the app is ready (ONL-3632).
 */
export function startLaunchAcceleration(app = electron.app): AccelerationMode {
  const decision = decideAcceleration(readStoredAcceleration(), process.platform, app.getVersion());
  if (decision.mode === 'software') app.disableHardwareAcceleration();
  launch = createGpuRecovery(decision.canEscalate, {
    rememberSoftware: () => rememberSoftwareAcceleration(app.getVersion()),
    relaunch: (detail) => void relaunchWithoutAcceleration(detail, app),
    deadEnd: (detail) => {
      void captureDurable('gpu_recovery', { outcome: 'dead_end', gpu_crashes: detail.gpuCrashes });
    },
  });
  return decision.mode;
}

export function noteGpuCrash(): void {
  launch?.gpuCrashed();
}

export function noteLaunchSettled(): void {
  launch?.launchSettled();
}

export function noteTabRecoveryExhausted(): void {
  launch?.tabRecoveryExhausted();
}

export function cancelGpuRecovery(): void {
  launch?.cancelled();
}

/** The same cap the quit teardown puts on its drain: the relaunch is what the person is waiting for, not the report. */
const REPORT_CAP_MS = 800;

async function relaunchWithoutAcceleration(detail: { trigger: EscalationTrigger; gpuCrashes: number }, app: typeof electron.app): Promise<void> {
  logger.warn('relaunching with hardware acceleration off', { trigger: detail.trigger, gpu_crashes: detail.gpuCrashes });
  // `captureDurable`, not `capture`: a queued POST does not survive the relaunch (ONL-2350). Capped and caught, because
  // `captureDurable` awaits the POST when the write did not persist, and a stalled one would strand the launch on the dead tab.
  await Promise.race([
    captureDurable('gpu_recovery', {
      outcome: 'relaunching_without_acceleration',
      trigger: detail.trigger,
      gpu_crashes: detail.gpuCrashes,
    }).catch((error: unknown) => {
      logger.warn('the recovery report failed', { error });
    }),
    new Promise((resolve) => setTimeout(resolve, REPORT_CAP_MS)),
  ]);
  app.relaunch();
  app.quit();
}
