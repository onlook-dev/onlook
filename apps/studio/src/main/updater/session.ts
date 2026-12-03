import type { AppUpdater } from 'electron-updater';
import { CancellationToken } from 'builder-util-runtime';
import { isDiskFull } from '@studio/events';
import { setTimeout as delay } from 'node:timers/promises';
import { gt } from 'semver';
import { log } from '../log/index.js';
import { reportUpdateFailure, updateAuthorizationDenied, updateHttpStatus, updateSocketFailure, type UpdateFailureStage } from './check.js';
import type { UpdateMachine } from './machine.js';
import { capture } from '../telemetry/index.js';
import { isWindows } from '../env/platform.js';

const logger = log('updater');

type RunPhase = 'checking' | 'downloading' | 'waiting-check' | 'waiting-download' | 'staging';
interface UpdateRun {
  phase: RunPhase;
  onlineVersion: number;
  requested: boolean;
  error?: Error;
  percent: number;
  cancellation: CancellationToken;
}
type SessionState = { phase: 'idle' } | { phase: 'running'; run: UpdateRun } | { phase: 'backoff-offline'; requested: boolean } | { phase: 'disposed' };

function disconnected(error: unknown): boolean {
  return error instanceof Error && /^net::ERR_(?:INTERNET_DISCONNECTED|NETWORK_IO_SUSPENDED)\b/.test(error.message);
}

function retryable(error: unknown): boolean {
  if (isDiskFull(error) || updateAuthorizationDenied(error)) return false;
  const status = updateHttpStatus(error);
  if (status !== undefined) return status >= 500 && status <= 599;
  if (updateSocketFailure(error)) return true;
  return error instanceof Error && /^net::ERR_(?:CONNECTION_RESET|CONNECTION_CLOSED|CONNECTION_ABORTED|CONNECTION_TIMED_OUT|TIMED_OUT|NETWORK_CHANGED|CONTENT_LENGTH_MISMATCH)\b/.test(error.message);
}

export interface NativeStageEmitter {
  on(event: 'update-downloaded', listener: () => void): unknown;
  removeListener(event: 'update-downloaded', listener: () => void): unknown;
}

export function createUpdateSession(
  updater: AppUpdater,
  machine: UpdateMachine,
  nativeUpdater?: NativeStageEmitter,
  report: typeof reportUpdateFailure = reportUpdateFailure,
  wait: (ms: number, signal: AbortSignal) => Promise<void> = (ms, signal) => delay(ms, undefined, { signal }),
  options: { refusedVersion?: string | null; onRefusedVersionChange?: (version: string | null) => void; isOnline?: () => boolean } = {},
): { check(requested?: boolean): Promise<void>; online(): Promise<void>; restart(): void; dispose(): void } {
  let state: SessionState = { phase: 'idle' };
  const lifetime = new AbortController();
  let refusedVersion = options.refusedVersion ?? null;
  const isOnline = options.isOnline ?? (() => true);
  let onlineVersion = 0;
  let attemptedVersion: string | undefined;
  const currentRun = (): UpdateRun | undefined => state.phase === 'running' ? state.run : undefined;
  const owns = (run: UpdateRun): boolean => currentRun() === run;
  const pauseAuthorization = (version: string | null): void => {
    if (refusedVersion === version) return;
    refusedVersion = version;
    options.onRefusedVersionChange?.(version);
  };
  const canAttempt = (version: string): boolean => currentRun()?.requested === true || version !== refusedVersion;
  const reported = new WeakSet<Error>();
  const failure = (error: Error): void => {
    if (lifetime.signal.aborted) return;
    if (reported.has(error)) return;
    reported.add(error);
    const phase = currentRun()?.phase;
    const failedStage: UpdateFailureStage = machine.isStaging() || phase === 'staging' || (!currentRun() && machine.current().status === 'downloaded')
      ? 'install' : phase === 'downloading' || phase === 'waiting-download' ? 'download' : 'check';
    const denied = updateAuthorizationDenied(error) && attemptedVersion !== undefined;
    const alreadyPaused = refusedVersion === attemptedVersion;
    if (denied && attemptedVersion) {
      pauseAuthorization(attemptedVersion);
      updater.autoInstallOnAppQuit = false;
    }
    logger.warn('update failed', { stage: failedStage, error });
    if (!denied || !alreadyPaused) report(failedStage, error);
    machine.failed(denied ? 'UPDATE_AUTHORIZATION_DENIED' : isDiskFull(error) ? 'ENOSPC' : error.message.split('\n')[0] ?? error.message, denied ? 'install' : failedStage);
  };
  const onError = (error: Error): void => {
    if (state.phase === 'backoff-offline') return;
    const run = currentRun();
    if (run && (run.phase === 'waiting-check' || run.phase === 'waiting-download') && run.error === error) return;
    if (run && (run.phase === 'checking' || run.phase === 'downloading')) run.error = error;
    else failure(error);
  };
  const checking = (): void => { if (currentRun()?.phase === 'checking') machine.checking(); };
  const available = (info: { version: string }): void => {
    if (currentRun()?.phase === 'checking' && canAttempt(info.version)) machine.available(info.version);
  };
  const upToDate = (): void => {
    const run = currentRun();
    if (run?.phase !== 'checking') return;
    if (run.requested && refusedVersion) {
      pauseAuthorization(null);
      updater.autoInstallOnAppQuit = true;
    }
    if (!refusedVersion || run.requested) machine.upToDate();
  };
  const progress = (info: { percent: number }): void => {
    const run = currentRun();
    if (run?.phase !== 'downloading') return;
    run.percent = Math.max(run.percent, Math.round(info.percent));
    machine.downloading(run.percent);
  };
  const downloaded = (info: { version: string }): void => {
    const run = currentRun();
    if (run?.phase !== 'downloading' || info.version !== attemptedVersion) return;
    run.phase = 'staging';
    logger.info('downloaded', { version: info.version });
    machine.downloaded(info.version);
  };
  const staged = (): void => {
    logger.info('prepared for install', { version: machine.current().version });
    const prepared = machine.current().status === 'downloaded';
    machine.nativeStaged();
    if (prepared) pauseAuthorization(null);
  };
  const retry = async <Result>(run: UpdateRun, phase: 'checking' | 'downloading', perform: () => Promise<Result>): Promise<Result> => {
    for (let attempt = 0; ; attempt += 1) {
      lifetime.signal.throwIfAborted();
      if (!owns(run)) throw new Error('Update run superseded');
      if (!isOnline()) throw new Error('net::ERR_INTERNET_DISCONNECTED');
      run.phase = phase;
      run.error = undefined;
      try {
        const result = await perform();
        lifetime.signal.throwIfAborted();
        if (!owns(run)) throw new Error('Update run superseded');
        if (run.error) throw run.error;
        return result;
      } catch (error) {
        if (!owns(run) || !isOnline() || disconnected(error) || currentRun()?.phase === 'staging' || !retryable(error) || attempt >= 2) throw error;
      }
      run.phase = phase === 'checking' ? 'waiting-check' : 'waiting-download';
      await wait(1000 * 2 ** attempt, lifetime.signal);
      lifetime.signal.throwIfAborted();
    }
  };

  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = !refusedVersion;
  if (refusedVersion) machine.failed('UPDATE_AUTHORIZATION_DENIED', 'install');
  updater.on('checking-for-update', checking);
  updater.on('update-available', available);
  updater.on('update-not-available', upToDate);
  updater.on('download-progress', progress);
  updater.on('update-downloaded', downloaded);
  updater.on('error', onError);
  nativeUpdater?.on('update-downloaded', staged);

  const session = {
    async check(requested = false): Promise<void> {
      if (state.phase === 'disposed') return;
      if (state.phase === 'backoff-offline') {
        state.requested ||= requested;
        return;
      }
      if (state.phase === 'running') {
        if (requested) {
          state.run.requested = true;
          machine.claimCheck();
        }
        return;
      }
      if (machine.isStaging() || machine.current().restarting) return;
      if (!isOnline()) {
        state = { phase: 'backoff-offline', requested };
        return;
      }
      updater.autoInstallOnAppQuit = !refusedVersion;
      const run: UpdateRun = { phase: 'checking', onlineVersion, requested, percent: 0, cancellation: new CancellationToken() };
      state = { phase: 'running', run };
      capture('update_check_started', { requested });
      const prior = machine.current();
      const stagedVersion = prior.status === 'downloaded' ? prior.version : undefined;
      if (requested) machine.requestCheck();
      try {
        const result = await retry(run, 'checking', () => updater.checkForUpdates());
        if (!owns(run)) return;
        capture('update_check_completed', { requested, outcome: result?.isUpdateAvailable ? 'available' : 'up_to_date' });
        if (result && !result.isUpdateAvailable && run.requested && refusedVersion) upToDate();
        if (result?.isUpdateAvailable && canAttempt(result.updateInfo.version) && (!stagedVersion || gt(result.updateInfo.version, stagedVersion))) {
          attemptedVersion = result.updateInfo.version;
          updater.autoInstallOnAppQuit = true;
          await retry(run, 'downloading', () => updater.downloadUpdate(run.cancellation));
        }
      } catch (error) {
        if (!owns(run)) return;
        if (!isOnline() || disconnected(error)) {
          failure(error instanceof Error ? error : new Error(String(error)));
          state = { phase: 'backoff-offline', requested: run.requested };
          machine.checkFinished();
        } else failure(error instanceof Error ? error : new Error(String(error)));
      } finally {
        const current = machine.current();
        if (!lifetime.signal.aborted && refusedVersion && current.status !== 'downloaded' && current.status !== 'error') {
          machine.failed('UPDATE_AUTHORIZATION_DENIED', 'install');
        }
        if (owns(run)) {
          state = { phase: 'idle' };
          machine.checkFinished();
        }
      }
      if (run.onlineVersion !== onlineVersion) await resumeOnline();
    },
    async online(): Promise<void> {
      if (state.phase === 'disposed' || !isOnline()) return;
      onlineVersion += 1;
      await resumeOnline();
    },
    restart(): void {
      if (!machine.canRestart()) return;
      if (state.phase === 'disposed') return;
      if (state.phase === 'idle' && !machine.isStaging()) void session.check();
      machine.restart(() => {
        try {
          if (isWindows()) updater.quitAndInstall(true, true);
          else updater.quitAndInstall();
        } catch (error) {
          failure(error instanceof Error ? error : new Error(String(error)));
        }
      });
    },
    dispose(): void {
      const run = currentRun();
      state = { phase: 'disposed' };
      lifetime.abort();
      run?.cancellation.cancel();
      updater.removeListener('checking-for-update', checking);
      updater.removeListener('update-available', available);
      updater.removeListener('update-not-available', upToDate);
      updater.removeListener('download-progress', progress);
      updater.removeListener('update-downloaded', downloaded);
      updater.removeListener('error', onError);
      nativeUpdater?.removeListener('update-downloaded', staged);
      machine.dispose();
    },
  };
  async function resumeOnline(): Promise<void> {
    if (state.phase !== 'backoff-offline' || !isOnline()) return;
    const requested = state.requested;
    state = { phase: 'idle' };
    await session.check(requested);
  }
  return session;
}
