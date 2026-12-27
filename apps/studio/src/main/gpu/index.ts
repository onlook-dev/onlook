import electron from 'electron';
import { isWindows } from '../env/platform.js';
import { log } from '../log/index.js';
import { captureDurable } from '../telemetry/index.js';
import { decideAcceleration, readStoredAcceleration, rememberSoftwareAcceleration, type AccelerationMode, type StoredAcceleration } from './acceleration.js';
import { createGpuRecovery, type EscalationTrigger, type GpuRecovery } from './recovery.js';

const logger = log('gpu');

/** The relaunch is what the person is waiting for, not the report. */
const REPORT_CAP_MS = 800;

let recovery: GpuRecovery | undefined;
let quitting = false;

export function startLaunchAcceleration(app = electron.app): AccelerationMode {
  let mode: AccelerationMode = 'hardware';
  let canEscalate = false;
  try {
    // Only Windows escalates, and only Windows ever writes the record, so no other platform pays for the read.
    const stored: StoredAcceleration = isWindows(process.platform) ? readStoredAcceleration() : { kind: 'none' };
    const decision = decideAcceleration(stored, process.platform, app.getVersion());
    canEscalate = decision.canEscalate;
    if (decision.mode === 'software') {
      app.disableHardwareAcceleration();
      mode = 'software';
    }
  } catch (error) {
    // Module scope, before anything else runs: a throw here would be an app that does not start at all.
    logger.warn('could not decide hardware acceleration', { error });
  }
  recovery = createGpuRecovery(canEscalate, {
    rememberSoftware: () => rememberSoftwareAcceleration(app.getVersion()),
    relaunch: (detail) => void relaunchWithoutAcceleration(detail, app),
    deadEnd: (detail) => void report({ outcome: 'dead_end', gpu_crashes: detail.gpuCrashes }),
  });
  return mode;
}

export function noteGpuCrash(): void {
  recovery?.gpuCrashed();
}

export function noteLaunchPainted(): void {
  recovery?.launchPainted();
}

export function noteTabRecoveryExhausted(reloadsSpent: boolean): void {
  recovery?.tabRecoveryExhausted(reloadsSpent);
}

export function cancelGpuRecovery(): void {
  quitting = true;
  recovery?.launchCancelled();
}

export function resetGpuRecoveryForTesting(): void {
  recovery = undefined;
  quitting = false;
}

// `captureDurable`, not `capture`: a queued POST does not survive the relaunch (ONL-2350).
async function report(properties: { outcome: 'relaunching_without_acceleration' | 'dead_end'; trigger?: EscalationTrigger; gpu_crashes: number }): Promise<void> {
  try {
    await captureDurable('gpu_recovery', properties);
  } catch (error) {
    logger.warn('the recovery report failed', { error });
  }
}

async function relaunchWithoutAcceleration(detail: { trigger: EscalationTrigger; gpuCrashes: number }, app: typeof electron.app): Promise<void> {
  logger.warn('relaunching with hardware acceleration off', { trigger: detail.trigger, gpu_crashes: detail.gpuCrashes });
  // Capped: `captureDurable` awaits the POST when the write did not persist, and a stalled one would strand the launch on the dead Tab.
  await Promise.race([
    report({ outcome: 'relaunching_without_acceleration', trigger: detail.trigger, gpu_crashes: detail.gpuCrashes }),
    new Promise((resolve) => setTimeout(resolve, REPORT_CAP_MS)),
  ]);
  // A quit that landed while the report was in flight is the person's, not ours: `relaunch()` would turn it into a restart.
  if (quitting) return;
  app.relaunch();
  app.quit();
}
