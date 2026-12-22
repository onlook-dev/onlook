
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { type ClaudeShim, type ClaudeShimOptions, readClaudeShimState, writeClaudeShim } from '@studio/fixtures';
import { claudeBinaryPath } from '../agent-host/cli-path.js';
import type { Env as ChildEnv } from '../env/shell-env.js';
import { spawnLoginChild, startClaudeLogin, validateLoginUrl, type ClaudeLoginHandle, type LoginSpawn } from './login.js';
import { claudeAuthStatus } from './status.js';

const workDir = mkdtempSync(join(tmpdir(), 'claude-login-shim-'));
after(() => {
  rmSync(workDir, { recursive: true, force: true });
});

const DEADLINE_MS = 10_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(what: string, check: () => boolean, ms = DEADLINE_MS): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (check()) return;
    await sleep(20);
  }
  assert.fail(`timed out waiting for ${what}`);
}

let shimCount = 0;
function shim(opts?: ClaudeShimOptions): ClaudeShim {
  shimCount += 1;
  return writeClaudeShim(join(workDir, `root-${shimCount}`), opts);
}

/** Where a CLI's own output puts the login URL relative to the marker the reader looks for. */
function visitShape(output: string): 'next-line' | 'same-line' | 'none' {
  const at = output.indexOf('visit:');
  if (at === -1) return 'none';
  return /^[^\S\n]*\r?\n/.test(output.slice(at + 'visit:'.length)) ? 'next-line' : 'same-line';
}

function recordingSpawn(into: { text: string }): LoginSpawn {
  return (bin, args, options) => {
    const child = spawnLoginChild(bin, args, options);
    child.stdout.on('data', (chunk: string | Buffer) => {
      into.text += chunk.toString();
    });
    return child;
  };
}

function childEnv(target: ClaudeShim): ChildEnv {
  const env: ChildEnv = {};
  for (const [key, value] of Object.entries({ ...process.env, ...target.env })) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

describe('startClaudeLogin against the shim', () => {
  const start = (target: ClaudeShim): Promise<ClaudeLoginHandle> =>
    startClaudeLogin({ bin: target.bin, env: childEnv(target) });

  it('paste-invalid: the first code is rejected and the handle stays open for the second', async () => {
    const target = shim({ login: 'paste-invalid' });
    const handle = await start(target);
    let rejected = 0;
    handle.onRejected(() => { rejected += 1; });
    assert.equal(handle.submitCode('bad'), true);
    await until('the rejection', () => rejected === 1);
    assert.equal(readClaudeShimState(target.statePath).state, 'signed-out');
    assert.equal(handle.submitCode('good'), true);
    assert.equal(await handle.completed, 'exited');
    assert.equal(rejected, 1);
    assert.equal(readClaudeShimState(target.statePath).state, 'signed-in');
  });

  it('cancel kills the waiting child and completes as cancelled', async () => {
    const handle = await start(shim({ login: 'paste-accept' }));
    handle.cancel();
    assert.equal(await handle.completed, 'cancelled');
    await until('the child to exit', () => handle.exitCode() !== null);
  });

  it('reads the login page whichever line the CLI prints it on, and stands in by default for the wording the CLI prints today', async () => {
    for (const [visit, shape] of [[undefined, 'next-line'], ['next-line', 'next-line'], ['same-line', 'same-line']] as const) {
      const seen = { text: '' };
      const target = shim({ login: 'paste-accept', ...(visit === undefined ? {} : { visit }) });
      const handle = await startClaudeLogin({ bin: target.bin, env: childEnv(target), spawn: recordingSpawn(seen) });
      assert.ok(validateLoginUrl(handle.authUrl) !== undefined, `${visit}`);
      assert.equal(visitShape(seen.text), shape, `${visit}`);
      handle.cancel();
      await handle.completed;
    }
  });
});

describe('startClaudeLogin against the pinned Claude Code CLI', () => {
  const bin = claudeBinaryPath();

  // The only checks that read the real CLI's own wording; a stand-in cannot notice the bundled CLI changing it (ONL-3781).
  for (const [rendering, extra] of [['plain', {}], ['hyperlinked', { TERM_PROGRAM: 'iTerm.app' }]] as const) {
    it(`reads the login page out of the ${rendering} wording the bundled CLI prints`, async () => {
      assert.ok(bin !== undefined, 'the pinned Claude Code binary is installed');
      const root = mkdtempSync(join(workDir, 'pinned-'));
      const launcher = join(root, process.platform === 'win32' ? 'no-browser.cmd' : 'no-browser');
      writeFileSync(launcher, process.platform === 'win32' ? '@echo off\r\nexit 0\r\n' : '#!/bin/sh\nexit 0\n', { mode: 0o700 });
      const seen = { text: '' };
      const handle = await startClaudeLogin({
        bin,
        env: {
          ...(process.env.PATH === undefined ? {} : { PATH: process.env.PATH }),
          HOME: root,
          USERPROFILE: root,
          BROWSER: launcher,
          CLAUDE_CONFIG_DIR: join(root, 'config'),
          ...extra,
        },
        spawn: recordingSpawn(seen),
        urlTimeoutMs: 8_000,
      });
      try {
        // Never the URL itself in a failure message: it carries single-use PKCE state.
        assert.ok(validateLoginUrl(handle.authUrl) !== undefined, 'the pinned CLI printed a login page Studio accepts');
        assert.equal(visitShape(seen.text), 'next-line', 'the bundled CLI prints the login URL on the line after the marker');
      } finally {
        handle.cancel();
        await handle.completed;
        await until('the child to exit', () => handle.exitCode() !== null);
      }
    });
  }
});

describe('the status runner against the shim', () => {
  const verdict = async (target: ClaudeShim): Promise<string> =>
    JSON.stringify(await claudeAuthStatus({ bin: target.bin, env: childEnv(target) }));

  it('reads signed-in, signed-out and failed from the three exits', async () => {
    assert.match(await verdict(shim({ state: 'signed-in', email: 'wren@example.com', plan: 'pro' })), /signed-in/);
    assert.match(await verdict(shim({ state: 'signed-out' })), /signed-out/);
    assert.match(await verdict(shim({ state: 'failed' })), /failed/);
  });
});
