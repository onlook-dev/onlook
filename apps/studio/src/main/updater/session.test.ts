import { afterEach, describe, expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import { setImmediate as settle } from 'node:timers/promises';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppUpdater } from 'electron-updater';
import type { CancellationToken } from 'builder-util-runtime';
import type { UpdateState } from '@studio/events';
import { UpdateMachine } from './machine.js';
import { createUpdateSession } from './session.js';
import { createUpdateRecovery } from './recovery.js';
import { updateFailureOwner } from './check.js';

class UpdateFixture extends EventEmitter {
  autoDownload = true;
  autoInstallOnAppQuit = false;
  version = '1.2.3';
  stagedVersion: string | undefined;
  downloads: string[] = [];
  installs: string[] = [];
  installArguments: Array<[boolean?, boolean?]> = [];
  failCheck = false;
  failDownload = false;
  hasNothingNewer = false;
  checks = 0;
  pauseCheck = false;
  finishDownload: (() => void) | undefined;
  finishCheck: (() => void) | undefined;
  checkForUpdates = async () => {
    this.checks += 1;
    this.emit('checking-for-update');
    if (this.failCheck) throw new Error('net::ERR_NAME_NOT_RESOLVED');
    if (this.pauseCheck) await new Promise<void>((resolve) => { this.finishCheck = resolve; });
    if (this.hasNothingNewer) {
      this.emit('update-not-available', { version: this.version });
      return { isUpdateAvailable: false, updateInfo: { version: this.version } };
    }
    this.emit('update-available', { version: this.version });
    return { isUpdateAvailable: true, updateInfo: { version: this.version } };
  };
  downloadUpdate = async () => {
    this.downloads.push(this.version);
    await new Promise<void>((resolve, reject) => {
      this.finishDownload = () => {
        if (this.failDownload) {
          const error = new Error('download interrupted');
          this.emit('error', error);
          reject(error);
        } else {
          this.stagedVersion = this.version;
          this.emit('update-downloaded', { version: this.version });
          resolve();
        }
      };
    });
    return [];
  };
  quitAndInstall = (...args: [boolean?, boolean?]) => {
    this.installArguments.push(args);
    this.installs.push(this.stagedVersion ?? 'missing');
  };
}

const sessions: Array<ReturnType<typeof createUpdateSession>> = [];
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
afterEach(() => {
  for (const session of sessions.splice(0)) session.dispose();
  Object.defineProperty(process, 'platform', realPlatform);
});

function fixture(native = true, wait?: (delay: number, signal: AbortSignal) => Promise<void>, recovery: Parameters<typeof createUpdateSession>[5] = {}, isOnline?: () => boolean) {
  const seen: UpdateState[] = [];
  const reports: Array<{ stage: string; error: unknown }> = [];
  const updater = new UpdateFixture();
  const nativeUpdater = new EventEmitter();
  const machine = new UpdateMachine({ emit: (state) => seen.push(state), waitForNativeStage: native });
  const session = createUpdateSession(updater as unknown as AppUpdater, machine, native ? nativeUpdater : undefined, (stage, error) => { reports.push({ stage, error }); }, wait, { ...recovery, isOnline });
  sessions.push(session);
  const download = async () => {
    const check = session.check();
    await settle();
    updater.finishDownload?.();
    await check;
  };
  return { updater, nativeUpdater, machine, session, seen, reports, download };
}

describe('the real updater event sequence', () => {
  it('offline checks wait for the online event and coalesce repeated triggers', async () => {
    let online = false;
    const test = fixture(false, undefined, {}, () => online);
    test.updater.hasNothingNewer = true;
    for (let index = 0; index < 9; index += 1) await test.session.check();
    expect(test.updater.checks).toBe(0);
    online = true;
    await test.session.check();
    expect(test.updater.checks).toBe(0);
    await Promise.all([test.session.online(), test.session.online(), test.session.online()]);
    expect(test.updater.checks).toBe(1);
    await test.session.online();
    expect(test.updater.checks).toBe(1);
    test.session.dispose();
    await test.session.online();
    await test.session.check();
    expect(test.updater.checks).toBe(1);
  });

  it('waits for online instead of retrying a disconnected check', async () => {
    const delays: number[] = [];
    const test = fixture(false, async (delay) => { delays.push(delay); });
    let attempts = 0;
    test.updater.checkForUpdates = async () => {
      attempts += 1;
      throw new Error('net::ERR_INTERNET_DISCONNECTED');
    };
    await test.session.check();
    await test.session.check();
    expect(attempts).toBe(1);
    expect(delays).toEqual([]);
    test.updater.hasNothingNewer = true;
    await test.session.online();
    expect(attempts).toBe(2);
  });
  for (const dispose of [false, true]) {
    it(`remembers an online event before a disconnected check settles${dispose ? ' without reviving a disposed session' : ''}`, async () => {
      const test = fixture(false);
      let rejectCheck: (error: Error) => void = () => { throw new Error('Check did not start'); };
      let attempts = 0;
      test.updater.checkForUpdates = async () => {
        attempts += 1;
        if (attempts === 1) await new Promise<never>((_resolve, reject) => { rejectCheck = reject; });
        return { isUpdateAvailable: false, updateInfo: { version: test.updater.version } };
      };
      const checking = test.session.check();
      await test.session.online();
      if (dispose) test.session.dispose();
      rejectCheck(new Error('net::ERR_INTERNET_DISCONNECTED'));
      await checking;
      expect(attempts).toBe(dispose ? 1 : 2);
      await test.session.online();
      expect(attempts).toBe(dispose ? 1 : 2);
    });
  }
  for (const message of ['net::ERR_CONNECTION_RESET', 'net::ERR_CONNECTION_CLOSED', 'net::ERR_CONNECTION_ABORTED', 'net::ERR_NETWORK_CHANGED', 'net::ERR_TIMED_OUT', 'net::ERR_CONNECTION_TIMED_OUT (-118)', 'net::ERR_CONTENT_LENGTH_MISMATCH (-1)', 'socket hang up']) {
    it(`finishes an interrupted update download after ${message}`, async () => {
      const delays: number[] = [];
      const test = fixture(true, async (delay) => { delays.push(delay); });
      let attempts = 0;
      test.updater.downloadUpdate = async () => {
        attempts += 1;
        if (attempts < 3) {
          const error = new Error(message);
          test.updater.emit('error', error);
          throw error;
        }
        test.updater.emit('update-downloaded', { version: test.updater.version });
        return [];
      };
      await test.session.check();
      test.nativeUpdater.emit('update-downloaded');
      expect(attempts).toBe(3);
      expect(delays).toEqual([1000, 2000]);
      expect(test.updater.checks).toBe(1);
      expect(test.reports).toEqual([]);
      expect(test.machine.current()).toEqual({ status: 'downloaded', version: '1.2.3' });
    });
  }

  for (const code of ['ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE']) {
    it(`bounds ${code} retries and releases the run for a later successful check`, async () => {
      const delays: number[] = [];
      const test = fixture(true, async (delay) => { delays.push(delay); });
      let attempts = 0;
      test.updater.downloadUpdate = async () => {
        attempts += 1;
        const error = Object.assign(new Error('connection lost'), { code });
        test.updater.emit('error', error);
        throw error;
      };
      await test.session.check();
      expect(attempts).toBe(3);
      expect(delays).toEqual([1000, 2000]);
      expect(test.reports.map((report) => report.stage)).toEqual(['download']);
      test.updater.downloadUpdate = async () => {
        test.updater.emit('update-downloaded', { version: test.updater.version });
        return [];
      };
      await test.session.check();
      test.nativeUpdater.emit('update-downloaded');
      expect(test.machine.current().status).toBe('downloaded');
    });
  }

  it('never reports a download percent that goes backwards across a retry', async () => {
    const test = fixture(true, async () => {});
    let attempts = 0;
    test.updater.downloadUpdate = async () => {
      attempts += 1;
      test.updater.emit('download-progress', { percent: attempts === 1 ? 64 : 3 });
      if (attempts === 1) {
        const error = new Error('net::ERR_CONTENT_LENGTH_MISMATCH (-1)');
        test.updater.emit('error', error);
        throw error;
      }
      test.updater.emit('download-progress', { percent: 97 });
      test.updater.emit('update-downloaded', { version: test.updater.version });
      return [];
    };
    await test.session.check();
    test.nativeUpdater.emit('update-downloaded');
    const percents = test.seen.flatMap((state) => state.status === 'downloading' ? [state.percent] : []);
    expect(percents).toEqual([64, 64, 97]);
    expect(test.machine.current().status).toBe('downloaded');
  });

  for (const message of ['net::ERR_NAME_NOT_RESOLVED', 'net::ERR_CERT_AUTHORITY_INVALID', 'ERR_UPDATER_INVALID_SIGNATURE', 'ENOSPC', 'OSStatus error -60005.']) {
    it(`does not retry a permanent download failure: ${message}`, async () => {
      const delays: number[] = [];
      const test = fixture(true, async (delay) => { delays.push(delay); });
      let attempts = 0;
      test.updater.downloadUpdate = async () => {
        attempts += 1;
        throw new Error(message);
      };
      await test.session.check();
      expect(attempts).toBe(1);
      expect(delays).toEqual([]);
      expect(test.reports).toHaveLength(1);
    });
  }

  it('does not retry a signature rejection that carries its code instead of its message', async () => {
    const delays: number[] = [];
    const test = fixture(true, async (delay) => { delays.push(delay); });
    let attempts = 0;
    test.updater.downloadUpdate = async () => {
      attempts += 1;
      throw Object.assign(new Error('New version 1.2.3 is not signed by the application owner: certificate mismatch'), { code: 'ERR_UPDATER_INVALID_SIGNATURE' });
    };
    await test.session.check();
    expect(attempts).toBe(1);
    expect(delays).toEqual([]);
    expect(test.reports).toHaveLength(1);
  });

  it('fails a checksum mismatch at once even when a truncated download was retried', async () => {
    const delays: number[] = [];
    const test = fixture(true, async (delay) => { delays.push(delay); });
    const truncated = new Error('net::ERR_CONTENT_LENGTH_MISMATCH (-1)');
    const mismatch = new Error('sha512 checksum mismatch, expected 7dfc1a, got 2b90e4');
    let attempts = 0;
    test.updater.downloadUpdate = async () => {
      attempts += 1;
      const error = attempts === 1 ? truncated : mismatch;
      test.updater.emit('error', error);
      throw error;
    };
    await test.session.check();
    expect(attempts).toBe(2);
    expect(delays).toEqual([1000]);
    expect(test.reports.map((report) => report.stage)).toEqual(['download']);
    expect(test.reports[0]?.error).toBe(mismatch);
    expect(test.machine.current()).toEqual({ status: 'idle' });
  });

  it('finishes an interrupted update check after net::ERR_CONNECTION_TIMED_OUT', async () => {
    const delays: number[] = [];
    const test = fixture(true, async (delay) => { delays.push(delay); });
    const feed = test.updater.checkForUpdates;
    let attempts = 0;
    test.updater.checkForUpdates = async () => {
      attempts += 1;
      if (attempts < 3) {
        const error = new Error('net::ERR_CONNECTION_TIMED_OUT (-118)');
        test.updater.emit('error', error);
        throw error;
      }
      return feed();
    };
    test.updater.downloadUpdate = async () => {
      test.updater.emit('update-downloaded', { version: test.updater.version });
      return [];
    };
    await test.session.check();
    test.nativeUpdater.emit('update-downloaded');
    expect(attempts).toBe(3);
    expect(delays).toEqual([1000, 2000]);
    expect(test.reports).toEqual([]);
    expect(test.machine.current()).toEqual({ status: 'downloaded', version: '1.2.3' });
  });

  it('keeps one download owner while a reset retry waits and adopts an explicit check', async () => {
    let release: (() => void) | undefined;
    const test = fixture(true, async () => { await new Promise<void>((resolve) => { release = resolve; }); });
    let attempts = 0;
    test.updater.downloadUpdate = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('net::ERR_CONNECTION_RESET');
      test.updater.emit('update-downloaded', { version: test.updater.version });
      return [];
    };
    const check = test.session.check();
    await settle();
    await test.session.check(true);
    await test.session.check();
    expect(test.updater.checks).toBe(1);
    expect(attempts).toBe(1);
    release?.();
    await check;
    test.nativeUpdater.emit('update-downloaded');
    expect(attempts).toBe(2);
    expect(test.machine.current().status).toBe('downloaded');
    expect(test.reports).toEqual([]);
  });

  it('cancels the active download and ignores its late events and result after disposal', async () => {
    const test = fixture();
    let token: CancellationToken | undefined;
    let finish: (() => void) | undefined;
    test.updater.downloadUpdate = async (cancellation?: CancellationToken) => {
      token = cancellation;
      await new Promise<void>((resolve) => { finish = resolve; });
      test.updater.emit('download-progress', { percent: 99 });
      test.updater.emit('update-downloaded', { version: test.updater.version });
      return [];
    };
    const check = test.session.check();
    await settle();
    test.session.dispose();
    const seen = test.seen.length;
    expect(token?.cancelled).toBe(true);
    finish?.();
    await check;
    await test.session.check(true);
    expect(test.seen).toHaveLength(seen);
    expect(test.reports).toEqual([]);
    expect(test.updater.checks).toBe(1);
  });

  it('does not download a stale feed result after disposal', async () => {
    const test = fixture();
    test.updater.pauseCheck = true;
    const check = test.session.check();
    await settle();
    test.session.dispose();
    const seen = test.seen.length;
    test.updater.finishCheck?.();
    await check;
    expect(test.updater.downloads).toEqual([]);
    expect(test.seen).toHaveLength(seen);
    expect(test.reports).toEqual([]);
  });

  it('does not retry a reset during native preparation', async () => {
    const delays: number[] = [];
    const test = fixture(true, async (delay) => { delays.push(delay); });
    let attempts = 0;
    test.updater.downloadUpdate = async () => {
      attempts += 1;
      test.updater.emit('update-downloaded', { version: test.updater.version });
      const error = new Error('net::ERR_CONNECTION_RESET');
      test.updater.emit('error', error);
      throw error;
    };
    await test.session.check();
    expect(delays).toEqual([]);
    expect(attempts).toBe(1);
    expect(test.reports.map((report) => report.stage)).toEqual(['install']);
  });

  for (const stage of ['check', 'download'] as const) {
    it(`keeps a repeated ${stage} error quiet during backoff when the retry recovers`, async () => {
      const error = new Error('net::ERR_CONNECTION_RESET');
      const delays: number[] = [];
      const test = fixture(true, async (delay) => {
        delays.push(delay);
        test.updater.emit('error', error);
      });
      let attempts = 0;
      if (stage === 'check') {
        const check = test.updater.checkForUpdates;
        test.updater.checkForUpdates = async () => {
          attempts += 1;
          if (attempts === 1) {
            test.updater.emit('error', error);
            throw error;
          }
          return check();
        };
      } else {
        const download = test.updater.downloadUpdate;
        test.updater.downloadUpdate = async () => {
          attempts += 1;
          if (attempts === 1) {
            test.updater.emit('error', error);
            throw error;
          }
          return download();
        };
      }
      await test.download();
      test.nativeUpdater.emit('update-downloaded');
      expect(attempts).toBe(2);
      expect(delays).toEqual([1000]);
      expect(test.reports).toEqual([]);
      expect(test.machine.current().status).toBe('downloaded');
    });
  }

  for (const platform of ['win32', 'darwin', 'linux'] as const) {
    it(`restarts with ${platform === 'win32' ? 'silent installation and relaunch' : 'unchanged installer defaults'} on ${platform}`, async () => {
      Object.defineProperty(process, 'platform', { ...realPlatform, value: platform });
      const test = fixture(platform === 'darwin');
      await test.download();
      expect(test.updater.autoInstallOnAppQuit).toBe(true);
      expect(test.updater.installArguments).toEqual([]);

      test.session.restart();
      await settle();
      test.updater.finishDownload?.();
      await settle();
      if (platform === 'darwin') {
        expect(test.updater.installArguments).toEqual([]);
        test.nativeUpdater.emit('update-downloaded');
      }

      expect(test.updater.installArguments).toEqual([platform === 'win32' ? [true, true] : []]);
      expect(test.updater.installs).toEqual(['1.2.3']);
      expect(test.updater.autoInstallOnAppQuit).toBe(true);
    });
  }

  for (const status of [403, 404, 500, 503]) {
    it(`reports download HTTP ${status} once after bounded retries`, async () => {
      const delays: number[] = [];
      const test = fixture(false, async (delay) => { delays.push(delay); });
      let attempts = 0;
      test.updater.downloadUpdate = async () => {
        attempts += 1;
        const error = new Error(`Cannot download "https://updates.example/update.zip", status ${status}: unavailable`);
        test.updater.emit('error', error);
        throw error;
      };
      await test.session.check(true);
      expect(attempts).toBe(status >= 500 ? 3 : 1);
      expect(delays).toEqual(status >= 500 ? [1000, 2000] : []);
      expect(test.reports).toHaveLength(1);
      expect(test.reports[0]?.stage).toBe('download');
      expect(test.machine.current().status).toBe('idle');
    });
  }

  it('pauses a native authorization failure emitted and rejected during download without retrying it', async () => {
    const delays: number[] = [];
    const test = fixture(true, async (delay) => { delays.push(delay); });
    test.updater.downloadUpdate = async () => {
      const error = new Error('OSStatus error -60005.');
      test.updater.emit('error', error);
      throw error;
    };
    await test.session.check();
    await test.session.check();
    expect(delays).toEqual([]);
    expect(test.machine.current()).toEqual({ status: 'error', message: 'UPDATE_AUTHORIZATION_DENIED' });
    expect(test.reports).toHaveLength(1);
    expect(test.updater.autoInstallOnAppQuit).toBe(false);
  });

  it('restores an authorization pause after relaunch and saves recovery only after native preparation', async () => {
    const saved: Array<string | null> = [];
    const test = fixture(true, undefined, { refusedVersion: '1.2.3', onRefusedVersionChange: (version) => { saved.push(version); } });
    await test.session.check();
    expect(test.updater.downloads).toEqual([]);
    expect(test.updater.checks).toBe(1);
    expect(test.updater.autoInstallOnAppQuit).toBe(false);
    expect(test.machine.current()).toEqual({ status: 'error', message: 'UPDATE_AUTHORIZATION_DENIED' });
    const retry = test.session.check(true);
    await settle();
    test.updater.finishDownload?.();
    await retry;
    expect(saved).toEqual([]);
    test.nativeUpdater.emit('update-downloaded');
    expect(saved).toEqual([null]);
    test.updater.version = '1.2.4';
    const background = test.session.check();
    await settle();
    expect(test.updater.downloads).toHaveLength(2);
    test.updater.finishDownload?.();
    await background;
  });

  it('cancels download retries when disposed during backoff', async () => {
    let enteredBackoff: (() => void) | undefined;
    const backoff = new Promise<void>((resolve) => { enteredBackoff = resolve; });
    const test = fixture(false, async (_delay, signal) => {
      enteredBackoff?.();
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    let attempts = 0;
    test.updater.downloadUpdate = async () => {
      attempts += 1;
      throw new Error('503 Service Unavailable');
    };
    const check = test.session.check();
    await backoff;
    test.session.dispose();
    await check;
    expect(attempts).toBe(1);
    expect(test.reports).toEqual([]);
  });

  it('saves an authorization pause once even when native errors repeat', async () => {
    const saved: Array<string | null> = [];
    const test = fixture(true, undefined, { onRefusedVersionChange: (version) => { saved.push(version); } });
    await test.download();
    test.updater.emit('error', new Error('OSStatus error -60005.'));
    test.updater.emit('error', new Error('OSStatus error -60005.'));
    await test.session.check();
    expect(saved).toEqual(['1.2.3']);
    expect(test.reports).toHaveLength(1);
    expect(test.updater.downloads).toHaveLength(1);
  });

  it('pauses automatic updates after macOS denies authorization and allows an explicit retry', async () => {
    const test = fixture();
    await test.download();
    test.updater.emit('error', new Error('The operation couldn’t be completed. (OSStatus error -60005.)'));
    expect(test.machine.current()).toEqual({ status: 'error', message: 'UPDATE_AUTHORIZATION_DENIED' });
    expect(test.updater.autoInstallOnAppQuit).toBe(false);
    await test.session.check();
    expect(test.updater.downloads).toHaveLength(1);
    const retry = test.session.check(true);
    await settle();
    expect(test.updater.autoInstallOnAppQuit).toBe(true);
    test.updater.finishDownload?.();
    await retry;
    test.nativeUpdater.emit('update-downloaded');
    expect(test.machine.current().status).toBe('downloaded');
  });

  it('tries a newer release once after relaunch and pauses that release if refused too', async () => {
    const saved: Array<string | null> = [];
    const test = fixture(true, undefined, { refusedVersion: '1.2.3', onRefusedVersionChange: (version) => { saved.push(version); } });
    await test.session.check();
    expect(test.updater.downloads).toEqual([]);
    expect(test.seen.every((state) => state.message === 'UPDATE_AUTHORIZATION_DENIED')).toBe(true);
    test.updater.version = '1.2.4';
    await test.download();
    expect(test.updater.downloads).toEqual(['1.2.4']);
    test.updater.emit('error', new Error('OSStatus error -60005.'));
    expect(saved).toEqual(['1.2.4']);
    await test.session.check();
    expect(test.updater.downloads).toEqual(['1.2.4']);
    expect(test.updater.autoInstallOnAppQuit).toBe(false);
    expect(test.machine.current().message).toBe('UPDATE_AUTHORIZATION_DENIED');
  });

  it('does not clear a refused release on a late native preparation event', async () => {
    const saved: Array<string | null> = [];
    const test = fixture(true, undefined, { onRefusedVersionChange: (version) => { saved.push(version); } });
    await test.download();
    test.updater.emit('error', new Error('OSStatus error -60005.'));
    test.nativeUpdater.emit('update-downloaded');
    await test.session.check();
    expect(saved).toEqual(['1.2.3']);
    expect(test.updater.downloads).toEqual(['1.2.3']);
    expect(test.machine.current().message).toBe('UPDATE_AUTHORIZATION_DENIED');
  });

  it('preserves disk-full guidance if a newer release fails for an ordinary reason', async () => {
    const saved: Array<string | null> = [];
    const test = fixture(true, undefined, { refusedVersion: '1.2.2', onRefusedVersionChange: (version) => { saved.push(version); } });
    test.updater.downloadUpdate = async () => { throw new Error('No space left on device'); };
    await test.session.check();
    expect(test.machine.current()).toEqual({ status: 'error', message: 'ENOSPC' });
    expect(saved).toEqual([]);
    expect(test.reports).toHaveLength(1);
  });

  it('keeps refused-release guidance when the feed reports no update', async () => {
    const test = fixture(true, undefined, { refusedVersion: '1.2.3' });
    test.updater.hasNothingNewer = true;
    await test.session.check();
    expect(test.machine.current().message).toBe('UPDATE_AUTHORIZATION_DENIED');
    expect(test.updater.downloads).toEqual([]);
  });

  it.each(['1.2.4', '9999.0.0'])('tries an offered release below refused version %s after relaunch', async (refusedVersion) => {
    const directory = mkdtempSync(join(tmpdir(), 'update-rollback-'));
    const root = () => directory;
    createUpdateRecovery('1.2.2', root).onRefusedVersionChange(refusedVersion);
    const test = fixture(true, undefined, createUpdateRecovery('1.2.2', root));
    await test.download();
    expect(test.updater.downloads).toEqual(['1.2.3']);
    expect(test.machine.current()).toEqual({ status: 'downloaded', version: '1.2.3' });
  });

  it('clears the saved pause when a requested check finds no update', async () => {
    const saved: Array<string | null> = [];
    const test = fixture(true, undefined, { refusedVersion: '1.2.3', onRefusedVersionChange: (version) => { saved.push(version); } });
    test.updater.hasNothingNewer = true;
    await test.session.check(true);
    expect(saved).toEqual([null]);
    expect(test.machine.current()).toEqual({ status: 'up-to-date', requested: true });
    expect(test.updater.autoInstallOnAppQuit).toBe(true);
    test.updater.hasNothingNewer = false;
    await test.download();
    expect(test.updater.downloads).toEqual(['1.2.3']);
  });

  it('clears the pause when a requested check adopts a background check with no update', async () => {
    const saved: Array<string | null> = [];
    const test = fixture(true, undefined, { refusedVersion: '1.2.3', onRefusedVersionChange: (version) => { saved.push(version); } });
    test.updater.hasNothingNewer = true;
    test.updater.pauseCheck = true;
    const check = test.session.check();
    await settle();
    await test.session.check(true);
    test.updater.finishCheck?.();
    await check;
    expect(saved).toEqual([null]);
    expect(test.machine.current()).toEqual({ status: 'up-to-date', requested: true });
    expect(test.updater.downloads).toEqual([]);
  });

  it('clears a requested pause from a no-update result even without an updater event', async () => {
    const saved: Array<string | null> = [];
    const test = fixture(true, undefined, { refusedVersion: '1.2.3', onRefusedVersionChange: (version) => { saved.push(version); } });
    test.updater.checkForUpdates = async () => ({ isUpdateAvailable: false, updateInfo: { version: '1.2.2' } });
    await test.session.check(true);
    expect(saved).toEqual([null]);
    expect(test.machine.current()).toEqual({ status: 'up-to-date', requested: true });
  });

  it('does not pause automatic retries when an administrator prompt is canceled', async () => {
    const saved: Array<string | null> = [];
    const test = fixture(true, undefined, { onRefusedVersionChange: (version) => { saved.push(version); } });
    await test.download();
    test.updater.emit('error', new Error('OSStatus error -60006.'));
    expect(saved).toEqual([]);
    await test.download();
    expect(test.updater.downloads).toEqual(['1.2.3', '1.2.3']);
  });

  it('retries download server errors without reporting a recovered failure', async () => {
    const delays: number[] = [];
    const test = fixture(false, async (delay) => { delays.push(delay); });
    let attempts = 0;
    test.updater.downloadUpdate = async () => {
      attempts += 1;
      if (attempts < 3) {
        const error = new Error('Cannot download "https://updates.example/update.zip", status 503: Service Unavailable');
        test.updater.emit('error', error);
        throw error;
      }
      test.updater.emit('update-downloaded', { version: test.updater.version });
      return [];
    };
    await test.session.check(true);
    expect(attempts).toBe(3);
    expect(delays).toEqual([1000, 2000]);
    expect(test.reports).toEqual([]);
    expect(test.machine.current().status).toBe('downloaded');
  });

  for (const { label, error } of [
    { label: 'native text', error: new Error('No space left on device') },
    { label: 'errno only', error: Object.assign(new Error('write failed'), { code: 'ENOSPC' }) },
    { label: 'multiline', error: new Error('Unable to install update\nNo space left on device') },
    { label: 'Cocoa out of space in English', error: Object.assign(new Error('There isn’t enough space to save the update.'), { domain: 'NSCocoaErrorDomain', code: 640 }) },
    { label: 'Cocoa out of space in Korean', error: Object.assign(new Error('저장 공간이 부족합니다.'), { domain: 'NSCocoaErrorDomain', code: 640 }) },
  ]) {
    it(`shows disk-full guidance on the first failed download: ${label}`, async () => {
      const test = fixture(false);
      let attempts = 0;
      test.updater.downloadUpdate = async () => {
        attempts += 1;
        test.updater.emit('error', error);
        throw error;
      };
      await test.session.check();
      expect(attempts).toBe(1);
      expect(test.machine.current()).toEqual({ status: 'error', message: 'ENOSPC' });
      expect(test.reports).toEqual([{ stage: 'download', error }]);
      expect(updateFailureOwner(error)).toBe('environment');
    });
  }

  it('retries transient check errors with exponential backoff without reporting recovered errors', async () => {
    const delays: number[] = [];
    const test = fixture(false, async (delay) => { delays.push(delay); });
    let attempts = 0;
    test.updater.checkForUpdates = async () => {
      attempts += 1;
      test.updater.emit('checking-for-update');
      if (attempts < 3) {
        const error = Object.assign(new Error('500 Internal Server Error'), { statusCode: 500 });
        test.updater.emit('error', error);
        throw error;
      }
      test.updater.emit('update-not-available');
      return { isUpdateAvailable: false, updateInfo: { version: '1.2.3' } };
    };
    await test.session.check(true);
    expect(attempts).toBe(3);
    expect(delays).toEqual([1000, 2000]);
    expect(test.reports).toEqual([]);
    expect(test.seen.some((state) => state.status === 'error')).toBe(false);
    // The claim has to survive the awaited backoff, or the user who clicked gets no pill at all (ONL-2620).
    expect(test.machine.current()).toEqual({ status: 'up-to-date', requested: true });
  });

  for (const statusCode of [403, 404, 500, 503]) {
    it(`reports HTTP ${statusCode} once after only retryable checks exhaust their budget`, async () => {
      const delays: number[] = [];
      const test = fixture(false, async (delay) => { delays.push(delay); });
      let attempts = 0;
      test.updater.checkForUpdates = async () => {
        attempts += 1;
        test.updater.emit('checking-for-update');
        const error = Object.assign(new Error(`${statusCode} HTTP failure`), { statusCode });
        test.updater.emit('error', error);
        throw error;
      };
      await test.session.check(true);
      expect(attempts).toBe(statusCode >= 500 ? 3 : 1);
      expect(delays).toEqual(statusCode >= 500 ? [1000, 2000] : []);
      expect(test.reports.map((report) => report.stage)).toEqual(['check']);
      expect(test.machine.current().status).toBe('error');
      // A claim left behind would put a pill on the next check nobody asked for (ONL-2620).
      expect(test.machine.current().requested).toBeUndefined();
    });
  }

  it('does not overlap checks during backoff and cancels retries when disposed', async () => {
    let waiting: AbortSignal | undefined;
    let release: (() => void) | undefined;
    const test = fixture(false, async (_delay, signal) => {
      waiting = signal;
      await new Promise<void>((resolve) => { release = resolve; });
    });
    let attempts = 0;
    test.updater.checkForUpdates = async () => {
      attempts += 1;
      throw new Error('503 Service Unavailable');
    };
    const check = test.session.check(true);
    await settle();
    await test.session.check(true);
    expect(attempts).toBe(1);
    test.session.dispose();
    expect(waiting?.aborted).toBe(true);
    release?.();
    await check;
    expect(attempts).toBe(1);
    expect(test.reports).toEqual([]);
  });
  it('does not replace a staged beta with an older feed version', async () => {
    const test = fixture();
    test.updater.version = '0.0.0-beta.3002';
    await test.download();
    test.nativeUpdater.emit('update-downloaded');
    test.updater.version = '0.0.0-beta.3001';
    await test.session.check();
    expect(test.updater.downloads).toEqual(['0.0.0-beta.3002']);
    expect(test.machine.current().version).toBe('0.0.0-beta.3002');
  });

  it('downloads manually and never re-stages the same version', async () => {
    const test = fixture();
    await test.download();
    test.nativeUpdater.emit('update-downloaded');
    await test.session.check();
    expect(test.updater.autoDownload).toBe(false);
    expect(test.updater.downloads).toEqual(['1.2.3']);
    expect(test.machine.current()).toEqual({ status: 'downloaded', version: '1.2.3' });
  });

  it('holds a restart through replacement download AND native preparation', async () => {
    const test = fixture();
    await test.download();
    test.nativeUpdater.emit('update-downloaded');
    test.updater.version = '1.2.4';
    const refresh = test.session.check();
    await settle();
    test.session.restart();
    test.session.restart();
    expect(test.updater.installs).toEqual([]);
    test.updater.finishDownload?.();
    await refresh;
    expect(test.updater.installs).toEqual([]);
    expect(test.machine.current()).toEqual({ status: 'downloaded', version: '1.2.4', restarting: true });
    test.nativeUpdater.emit('update-downloaded');
    expect(test.updater.installs).toEqual(['1.2.4']);
    expect(test.seen.slice(2).every((state) => state.status === 'downloaded')).toBe(true);
  });

  it('does not overlap checks or downloads while native preparation is pending', async () => {
    const test = fixture();
    const check = test.session.check();
    await test.session.check(true);
    await settle();
    test.updater.finishDownload?.();
    await check;
    test.updater.version = '1.2.4';
    await test.session.check();
    expect(test.updater.downloads).toEqual(['1.2.3']);
  });

  it('shows disk-full guidance when macOS runs out of space while preparing an update', async () => {
    const test = fixture();
    await test.download();
    const error = Object.assign(new Error('저장 공간이 부족합니다.'), { domain: 'NSCocoaErrorDomain', code: 640 });
    test.updater.emit('error', error);
    expect(test.machine.current()).toEqual({ status: 'error', message: 'ENOSPC' });
    expect(test.reports).toEqual([{ stage: 'install', error }]);
  });

  it('cancels a held restart on a staging error and can retry successfully', async () => {
    const test = fixture();
    await test.download();
    test.session.restart();
    test.updater.emit('error', new Error('Squirrel preparation failed\nprivate stack'));
    expect(test.machine.current()).toEqual({ status: 'error', message: 'Squirrel preparation failed' });
    expect(test.reports.map((report) => report.stage)).toEqual(['install']);
    expect(test.updater.installs).toEqual([]);
    test.nativeUpdater.emit('update-downloaded');
    expect(test.updater.installs).toEqual([]);
    await test.download();
    test.nativeUpdater.emit('update-downloaded');
    expect(test.machine.current().restarting).toBeUndefined();
    test.session.restart();
    await settle();
    expect(test.updater.installs).toEqual(['1.2.3']);
  });

  it('keeps a prepared update through an offline refresh without counting it as an install error', async () => {
    const test = fixture();
    await test.download();
    test.nativeUpdater.emit('update-downloaded');
    test.updater.failCheck = true;
    await test.session.check();
    expect(test.machine.current()).toEqual({ status: 'downloaded', version: '1.2.3' });
    expect(test.reports.map((report) => report.stage)).toEqual(['check']);
  });

  it('installs the prepared update when the restart-time feed check is offline', async () => {
    const test = fixture();
    await test.download();
    test.nativeUpdater.emit('update-downloaded');
    test.updater.failCheck = true;
    test.session.restart();
    await settle();
    expect(test.updater.installs).toEqual(['1.2.3']);
    expect(test.machine.current()).toEqual({ status: 'downloaded', version: '1.2.3', restarting: true });
    expect(test.reports.map((report) => report.stage)).toEqual(['check']);
  });

  it.each([false, true])('keeps the prepared update after a replacement download fails with restart pending: %s', async (restarting) => {
    const test = fixture();
    await test.download();
    test.nativeUpdater.emit('update-downloaded');
    test.updater.version = '1.2.4';
    test.updater.failDownload = true;
    const refresh = test.session.check();
    await settle();
    if (restarting) test.session.restart();
    test.updater.finishDownload?.();
    await refresh;
    expect(test.machine.current()).toEqual({ status: 'downloaded', version: '1.2.3', ...(restarting ? { restarting: true } : {}) });
    expect(test.updater.installs).toEqual(restarting ? ['1.2.3'] : []);
    expect(test.reports.map((report) => report.stage)).toEqual(['download']);
    expect(test.seen.some((state) => state.status === 'error')).toBe(false);
  });

  it('reports an emitted and rejected download failure only once', async () => {
    const test = fixture(false);
    test.updater.failDownload = true;
    await test.download();
    expect(test.reports.map((report) => report.stage)).toEqual(['download']);
    expect(test.machine.current().status).toBe('idle');
  });

  it('leaves a periodic check with nothing to say unclaimed, and answers a requested one', async () => {
    const test = fixture();
    test.updater.hasNothingNewer = true;

    await test.session.check();
    expect(test.seen).toEqual([{ status: 'checking' }, { status: 'up-to-date' }]);

    await test.session.check(true);
    expect(test.seen.slice(2)).toEqual([
      { status: 'checking', requested: true },
      { status: 'checking', requested: true },
      { status: 'up-to-date', requested: true },
    ]);
  });

  it('answers a click that lands while a background check is still in flight', async () => {
    const test = fixture();
    test.updater.hasNothingNewer = true;
    test.updater.pauseCheck = true;

    const background = test.session.check();
    await settle();
    expect(test.seen).toEqual([{ status: 'checking' }]);

    await test.session.check(true);
    test.updater.finishCheck?.();
    await background;

    expect(test.seen.at(-1)).toEqual({ status: 'up-to-date', requested: true });
    expect(test.updater.downloads).toEqual([]);
  });

  it('checks the feed on a restart click instead of installing the hours-old download', async () => {
    const test = fixture();
    await test.download();
    test.nativeUpdater.emit('update-downloaded');
    test.updater.version = '1.2.4';
    test.session.restart();
    await settle();
    expect(test.updater.installs).toEqual([]);
    test.updater.finishDownload?.();
    await settle();
    test.nativeUpdater.emit('update-downloaded');
    expect(test.updater.installs).toEqual(['1.2.4']);
  });
});
