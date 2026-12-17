import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import { manualClock } from '@studio/fixtures';
import { captureShellEnv, githubCliEnv, isShellEnvFallback, mergeEnv, refreshUserEnv, resetUserEnvForTests as resetSharedEnv, resolvedUserEnv, userEnv, userEnvSync, type Env } from './shell-env.js';
import { type DeadlineClock, systemClock } from './deadline.js';
import { runCli } from './cli.js';
import { ghReader } from '../git-status/github/gh-reader.js';
import { autoInstall } from '../install/index.js';
import { activeLocale, setLocale, t } from '@studio/i18n';

const inherited = { SHELL: process.env['SHELL'], PATH: process.env['PATH'], STUDIO_GH_BIN: process.env['STUDIO_GH_BIN'] };
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const made: string[] = [];
const inheritedLocale = activeLocale();

afterEach(() => {
  resetSharedEnv();
  Object.defineProperty(process, 'platform', realPlatform);
  for (const key of ['SHELL', 'PATH', 'STUDIO_GH_BIN'] as const) {
    if (inherited[key] === undefined) delete process.env[key];
    else process.env[key] = inherited[key];
  }
  for (const directory of made.splice(0)) rmSync(directory, { recursive: true, force: true });
  setLocale(inheritedLocale);
});

function fixture(): string {
  const directory = mkdtempSync(join(tmpdir(), 'studio-env-recovery-'));
  made.push(directory);
  return directory;
}

function setup() {
  Object.defineProperty(process, 'platform', { ...realPlatform, value: 'darwin' });
  process.env['SHELL'] = '/test/shell';
  process.env['PATH'] = '/usr/bin:/bin';
  return manualClock();
}

function resetUserEnvForTests(capture = captureShellEnv, clock: DeadlineClock = systemClock): void {
  resetSharedEnv(capture, clock, () => ({ PATH: '/usr/bin:/bin', SHELL: '/test/shell', HOME: '/synthetic/home' }));
}

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

describe('shared shell environment recovery', () => {
  it('shares one normal startup capture and leaves no recovery work', async () => {
    const clock = setup();
    const capture = Promise.withResolvers<Env>();
    let captures = 0;
    resetUserEnvForTests(() => { captures += 1; return capture.promise; }, clock);
    const first = userEnv();
    const second = userEnv();
    expect(second).toBe(first);
    expect(userEnvSync()).toBeUndefined();
    capture.resolve({ PATH: '/toolchain/bin:/usr/bin' });
    const env = await first;
    expect(await second).toBe(env);
    expect(await resolvedUserEnv()).toBe(env);
    expect(await githubCliEnv()).toBe(env);
    expect(isShellEnvFallback(env)).toBe(false);
    expect(captures).toBe(1);
    expect(clock.pending).toBe(0);
  });

  for (const platform of ['darwin', 'linux'] as const) {
    it(`recovers every consumer on ${platform} without blocking reads`, async () => {
      const clock = setup();
      Object.defineProperty(process, 'platform', { ...realPlatform, value: platform });
      const capture = Promise.withResolvers<Env>();
      let captures = 0;
      resetUserEnvForTests(options => {
        captures += 1;
        if (captures === 1) return Promise.resolve(undefined);
        expect(options.timeoutMs).toBe(30_000);
        expect(options.interactiveOnly).toBe(true);
        return capture.promise;
      }, clock);
      const partial = await userEnv();
      expect(isShellEnvFallback(partial)).toBe(true);
      clock.advanceBy(0);
      expect(await userEnv()).toBe(partial);
      expect(await userEnv()).toBe(partial);
      expect(userEnvSync()).toBe(partial);
      expect(captures).toBe(2);
      let done = false;
      const completed = resolvedUserEnv().then(env => { done = true; return env; });
      await flush();
      expect(done).toBe(false);
      capture.resolve({ PATH: '/recovered/bin:/usr/bin', SHELL_VALUE: 'recovered' });
      const env = await completed;
      expect(await userEnv()).toBe(env);
      expect(await githubCliEnv()).toBe(env);
      expect(userEnvSync()).toBe(env);
      expect(env['PATH']).toBe('/recovered/bin:/usr/bin');
      expect(isShellEnvFallback(env)).toBe(false);
      expect(clock.pending).toBe(0);
    });
  }

  it('does not capture or schedule a shell on Windows', async () => {
    const clock = setup();
    Object.defineProperty(process, 'platform', { ...realPlatform, value: 'win32' });
    let captures = 0;
    resetUserEnvForTests(async () => { captures += 1; return undefined; }, clock);
    const env = await userEnv();
    expect(await githubCliEnv()).toBe(env);
    expect(await resolvedUserEnv()).toBe(env);
    expect(captures).toBe(0);
    expect(clock.pending).toBe(0);
    expect(isShellEnvFallback(env)).toBe(false);
  });

  for (const rejects of [false, true]) {
    it(`bounds and backs off ${rejects ? 'rejected' : 'failed'} recovery, then permits refresh`, async () => {
      const clock = setup();
      let captures = 0;
      resetUserEnvForTests(async () => {
        captures += 1;
        if (rejects) throw new Error('synthetic capture failure');
        return undefined;
      }, clock);
      const partial = await userEnv();
      const completed = resolvedUserEnv();
      for (const [index, interval] of [0, 30_000, 60_000, 120_000, 240_000].entries()) {
        if (interval > 0) {
          clock.advanceBy(interval - 1);
          expect(captures).toBe(index + 1);
          clock.advanceBy(1);
        } else clock.advanceBy(0);
        await flush();
        expect(captures).toBe(index + 2);
        expect(await userEnv()).toBe(partial);
      }
      expect(await completed).toBe(partial);
      expect(clock.pending).toBe(0);
      clock.advanceBy(86_400_000);
      expect(captures).toBe(6);
      await refreshUserEnv();
      expect(captures).toBe(7);
      expect(clock.pending).toBe(1);
    });
  }

  it('cancels a scheduled retry on reset', async () => {
    const clock = setup();
    let captures = 0;
    resetUserEnvForTests(async () => { captures += 1; return undefined; }, clock);
    await userEnv();
    expect(clock.pending).toBe(1);
    resetUserEnvForTests();
    expect(clock.pending).toBe(0);
    clock.advanceBy(60_000);
    expect(captures).toBe(1);
  });

  for (const oldResult of [undefined, { PATH: '/stale/bin' }]) {
    it(`ignores a superseded recovery ${oldResult ? 'success' : 'failure'} and aborts its owner`, async () => {
      const clock = setup();
      const capture = Promise.withResolvers<Env | undefined>();
      let captures = 0;
      let signal: AbortSignal | undefined;
      resetUserEnvForTests(options => {
        captures += 1;
        if (captures === 1) return Promise.resolve(undefined);
        if (captures === 2) { signal = options.signal; return capture.promise; }
        return Promise.resolve({ PATH: '/current/bin' });
      }, clock);
      await userEnv();
      clock.advanceBy(0);
      const completed = resolvedUserEnv();
      await flush();
      const refreshed = await refreshUserEnv();
      expect(signal?.aborted).toBe(true);
      capture.resolve(oldResult);
      await flush();
      expect(await completed).toBe(refreshed);
      expect(await userEnv()).toBe(refreshed);
      expect(await githubCliEnv()).toBe(refreshed);
      expect(userEnvSync()).toBe(refreshed);
      expect(clock.pending).toBe(0);
    });
  }

  it('keeps the last settled answer during refresh and ignores an obsolete initial capture', async () => {
    const clock = setup();
    const old = Promise.withResolvers<Env>();
    const fresh = Promise.withResolvers<Env>();
    let captures = 0;
    resetUserEnvForTests(() => {
      captures += 1;
      return captures === 1 ? old.promise : captures === 2 ? Promise.resolve({ PATH: '/current/bin' }) : fresh.promise;
    }, clock);
    const first = userEnv();
    const current = await refreshUserEnv();
    old.resolve({ PATH: '/stale/bin' });
    expect((await first)['PATH']).toBe('/stale/bin');
    expect(userEnvSync()).toBe(current);
    const refreshing = refreshUserEnv();
    expect(userEnvSync()).toBe(current);
    fresh.resolve({ PATH: '/fresh/bin' });
    expect(userEnvSync()).toBe(current);
    expect((await refreshing)['PATH']).toBe('/fresh/bin');
    expect(userEnvSync()?.['PATH']).toBe('/fresh/bin');
  });

  it('preserves inherited values, shell precedence and spawn overrides after recovery', async () => {
    const clock = setup();
    let captures = 0;
    resetUserEnvForTests(async () => ++captures === 1 ? undefined : { PATH: '/shell/bin', GIT_PAGER: 'less' }, clock);
    const partial = await userEnv();
    clock.advanceBy(0);
    const env = await resolvedUserEnv();
    expect(env['SHELL']).toBe(partial['SHELL']);
    expect(env['PATH']).toBe('/shell/bin');
    expect(mergeEnv(env, { GIT_PAGER: 'cat' })['GIT_PAGER']).toBe('cat');
  });

  it('keeps GitHub fallback paths temporary and recovers sign-in through the shared capture', async () => {
    const clock = setup();
    const tools = fixture();
    const project = fixture();
    const executable = join(tools, 'studio-test-gh');
    writeFileSync(executable, '#!/bin/sh\ncase "$1" in --version) echo "gh version 2.81.0";; auth) echo \'{"hosts":{"github.com":[{"login":"example-designer","state":"success","active":true}]}}\';; esac\n');
    chmodSync(executable, 0o755);
    process.env['STUDIO_GH_BIN'] = 'studio-test-gh';
    let captures = 0;
    resetUserEnvForTests(async () => ++captures === 1 ? undefined : { PATH: `${tools}:/usr/bin:/bin` }, clock);
    const reader = ghReader(project);
    expect(await reader.present()).toEqual({ ok: false, partial: true });
    const partial = await userEnv();
    const fallback = await githubCliEnv();
    expect(fallback['PATH']).toBe('/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin');
    expect(await githubCliEnv()).toBe(fallback);
    expect(partial['PATH']).toBe('/usr/bin:/bin');
    clock.advanceBy(0);
    const recovered = await resolvedUserEnv();
    expect(await githubCliEnv()).toBe(recovered);
    expect(await reader.present()).toEqual({ ok: true, value: true });
    expect(await reader.identity()).toEqual({ ok: true, value: { account: 'example-designer' } });
    expect(captures).toBe(2);
  });

  it('reports missing tools normally after a complete capture', async () => {
    const clock = setup();
    const directory = fixture();
    process.env['STUDIO_GH_BIN'] = 'studio-test-absent-gh';
    resetUserEnvForTests(async () => undefined, clock);
    const reader = ghReader(directory);
    expect(await reader.present()).toEqual({ ok: false, partial: true });
    resetUserEnvForTests(async () => ({ PATH: '/usr/bin:/bin' }), clock);
    expect(await reader.present()).toEqual({ ok: false, partial: false });
  });

  it('keeps missing-tool install errors localized while recovery is pending', async () => {
    const clock = setup();
    const directory = fixture();
    resetUserEnvForTests(async () => undefined, clock);
    const result = await runCli('studio-test-unavailable', directory, [], { timeoutMs: 1_000 });
    expect(result).toMatchObject({ ok: false, missing: true });
    writeFileSync(join(directory, 'package.json'), '{"packageManager":"bun@1.4.2"}');
    for (const locale of ['en', 'ja', 'zh-CN'] as const) {
      setLocale(locale);
      expect(await autoInstall(directory, async () => result)).toEqual({
        outcome: 'failed', manager: 'bun', detail: t('project.install.managerMissing', { manager: 'bun' }),
      });
    }
  });

  it('rejects project executables even when the shell environment is incomplete', async () => {
    const clock = setup();
    const project = fixture();
    const tools = fixture();
    resetUserEnvForTests(async () => undefined, clock);
    const executable = join(project, 'studio-test-untrusted');
    writeFileSync(executable, '#!/bin/sh\nprintf untrusted\n');
    chmodSync(executable, 0o755);
    symlinkSync(executable, join(tools, 'studio-test-untrusted'));
    let spawned = false;
    const result = await runCli('studio-test-untrusted', project, [], {
      timeoutMs: 1_000, env: { PATH: `.:${project}:${tools}` },
    }, {
      spawn: () => { spawned = true; throw new Error('Untrusted program must not spawn'); },
      signalGroup: () => {},
    });
    expect(result).toMatchObject({ ok: false, missing: true });
    expect(spawned).toBe(false);
  });
});
