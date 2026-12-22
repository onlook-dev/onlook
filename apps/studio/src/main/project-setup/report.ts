import type { ServerHost } from '../server/index.js';
import type { PreviewClaim } from '@studio/events';
import type { WorkspaceTelemetryProperties } from '../telemetry/events.js';
import type { FirstFrameAnswer } from '../workspace/setup-signals.js';
import { untilAborted, type ProjectSetupReportRefusal } from './runner.js';

const RUNNING_BOUND_MS = 60_000;

export type ProjectSetupReportFailure =
  | { kind: 'hostUnavailable' }
  | { kind: 'appNotSeen'; port: number; seconds: number }
  | { kind: 'frameNotPlaced'; reason: string };

export interface ProjectSetupReportDeps {
  host(): Pick<ServerHost, 'report' | 'awaitRunning'> | undefined;
  telemetryProperties(cwd: string): WorkspaceTelemetryProperties | undefined;
  noteReport(cwd: string, preview: PreviewClaim, signal: AbortSignal): Promise<FirstFrameAnswer>;
  placeFrame(cwd: string, preview: PreviewClaim, signal: AbortSignal): Promise<FirstFrameAnswer>;
  preview(cwd: string, port: number, folder?: string): PreviewClaim;
  failure(failure: ProjectSetupReportFailure): string;
}

export function createProjectSetupReport(deps: ProjectSetupReportDeps) {
  return async (cwd: string, folder: string, port: number, signal: AbortSignal): Promise<ProjectSetupReportRefusal | void> => {
    signal.throwIfAborted();
    const host = deps.host();
    if (!host) return { reason: deps.failure({ kind: 'hostUnavailable' }) };
    await untilAborted(host.report(cwd, folder, port, deps.telemetryProperties(cwd), signal), signal);
    signal.throwIfAborted();
    // The folder, not the port alone: another folder of this project can claim the port without watching it (ONL-3720).
    if (await untilAborted(host.awaitRunning(cwd, port, RUNNING_BOUND_MS, folder), signal) !== 'running') {
      return {
        reason: deps.failure({ kind: 'appNotSeen', port, seconds: Math.round(RUNNING_BOUND_MS / 1000) }),
        code: 'app_not_seen',
      };
    }
    signal.throwIfAborted();
    const preview = deps.preview(cwd, port, folder);
    const frame = await untilAborted(deps.noteReport(cwd, preview, signal), signal);
    signal.throwIfAborted();
    const placed = frame.kind === 'no-setup' ? await untilAborted(deps.placeFrame(cwd, preview, signal), signal) : frame;
    signal.throwIfAborted();
    if (placed.kind !== 'placed' && placed.kind !== 'already-shown') {
      return { reason: deps.failure({ kind: 'frameNotPlaced', reason: placed.kind === 'not-placed' ? placed.reason : '' }) };
    }
  };
}
