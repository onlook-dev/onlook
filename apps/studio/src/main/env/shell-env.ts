import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { log } from '../log/index.js';
import { envWithout, leadsOwnGroup, startChild } from './child.js';
import { type DeadlineClock, systemClock } from './deadline.js';
import { isMac, isWindows } from './platform.js';

const logger = log('env');

/** Per `CAPTURE_ARGV` rung; a wedged shell would otherwise be an app that never opens a window. */
const CAPTURE_TIMEOUT_MS = 5_000;
const RECOVERY_TIMEOUT_MS = 30_000;
const CAPTURE_RETRY_MS = 30_000;
const MAX_CAPTURE_RETRIES = 5;

const MAX_BUFFER = 8 * 1024 * 1024;
const fallbackEnvs = new WeakSet<Env>();

export type Env = Record<string, string>;

/** Split on the first `=` only: a value may contain any number (`LS_COLORS`). */
export function parseEnvBlock(raw: string): Env {
  const env: Env = {};
  for (const entry of raw.split('\0')) {
    if (!entry) continue;
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    env[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return env;
}

/** Last writer wins: a spawn site's own keys go last so a user's `GIT_PAGER=less` cannot wedge a pager in a child with no terminal. */
export function mergeEnv(...layers: Array<Env | NodeJS.ProcessEnv | undefined>): Env {
  const merged: Env = {};
  for (const layer of layers) {
    if (!layer) continue;
    for (const [key, value] of Object.entries(layer)) {
      if (value !== undefined) {
        const canonical = isWindows() ? key.toUpperCase() : key;
        merged[canonical] = value;
      }
    }
  }
  return merged;
}

/** `-i` first: `-l` alone skips `~/.zshrc`, where the toolchain lives, and that capture succeeds wrong (ONL-1902). The second rung is for a broken `~/.zshrc`. */
const CAPTURE_ARGV: ReadonlyArray<readonly string[]> = [
  ['-i', '-l', '-c'],
  ['-l', '-c'],
];

/** An rc's own output (an OSC 7 escape, say) fuses onto the first entry unfenced, and a fixed marker is one a user's value can spoof (ONL-1902). */
function fence(nonce: string): { command: string; begin: string; end: string } {
  const begin = `${nonce}:BEGIN`;
  const end = `${nonce}:END`;
  return { command: `printf '%s' '${begin}'; env -0; printf '%s' '${end}'`, begin, end };
}

/** The last pair: a shell under `set -x` echoes both markers before the payload. */
function betweenFence(raw: string, begin: string, end: string): string | undefined {
  const start = raw.lastIndexOf(begin);
  if (start < 0) return undefined;
  const from = start + begin.length;
  const stop = raw.lastIndexOf(end);
  return stop < from ? undefined : raw.slice(from, stop);
}

function killGroup(child: ChildProcess): void {
  if (child.pid === undefined || isWindows()) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // The group already exited.
  }
}

/** `spawn`, for `stdio: ignore`: an rc that reads stdin gets EOF instead of a pipe nobody closes. */
function probe(
  shell: string,
  argv: readonly string[],
  env: Env,
  timeoutMs: number,
  clock: DeadlineClock,
  signal?: AbortSignal,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(undefined);
      return;
    }
    let child;
    try {
      // A group of its own, so abandoning a wedged shell also ends what its rc started.
      child = startChild(shell, [...argv], { env, stdio: ['ignore', 'pipe', 'pipe'], detached: leadsOwnGroup() });
    } catch {
      resolve(undefined);
      return;
    }

    let out = '';
    let phase: 'running' | 'finished' = 'running';
    const finish = (value: string | undefined): void => {
      if (phase !== 'running') return;
      phase = 'finished';
      cancelDeadline();
      signal?.removeEventListener('abort', abandon);
      child.kill('SIGKILL');
      resolve(value);
    };
    const abandon = (): void => {
      if (phase === 'running') killGroup(child);
      finish(undefined);
    };
    const cancelDeadline = clock.after(timeoutMs, abandon);
    signal?.addEventListener('abort', abandon, { once: true });

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      out += chunk;
      if (out.length > MAX_BUFFER) abandon();
    });
    // Drained: an rc that fills the stderr pipe never reaches `env`.
    child.stderr?.resume();
    child.on('error', () => {
      finish(undefined);
    });
    child.on('close', () => {
      finish(out);
    });
  });
}

/** The closing marker is the gate, not the exit code: an interactive shell exits with whatever the rc left behind. */
export async function captureShellEnv(options: {
  shell: string;
  timeoutMs?: number;
  inherited?: NodeJS.ProcessEnv;
  clock?: DeadlineClock;
  signal?: AbortSignal;
  interactiveOnly?: boolean;
}): Promise<Env | undefined> {
  // Otherwise the shell reports it back and every later child that runs an `electron` binary gets a bare Node.
  const inherited = envWithout(mergeEnv(options.inherited ?? process.env), ['ELECTRON_RUN_AS_NODE']);
  const timeoutMs = options.timeoutMs ?? CAPTURE_TIMEOUT_MS;

  for (const argv of CAPTURE_ARGV) {
    if (options.signal?.aborted || (options.interactiveOnly && argv[0] !== '-i')) break;
    const nonce = randomUUID();
    const { command, begin, end } = fence(nonce);
    const raw = await probe(options.shell, [...argv, command], inherited, timeoutMs, options.clock ?? systemClock, options.signal);
    if (raw === undefined) continue;

    const payload = betweenFence(raw, begin, end);
    if (payload === undefined) continue;

    // An empty fence is a failure; read as an answer it replaces a working PATH with none.
    const parsed = parseEnvBlock(payload);
    if (Object.keys(parsed).length > 0) {
      if (argv[0] === '-l') {
        fallbackEnvs.add(parsed);
        logger.warn('interactive login-shell capture failed; using login-only environment', { captureMode: 'login-only' });
      }
      return parsed;
    }
  }

  return undefined;
}

function loginShell(): string | undefined {
  if (isWindows()) return undefined;
  return process.env['SHELL'] ?? '/bin/zsh';
}

let settled: Env | undefined;
let generation = 0;
let captureUserEnv = captureShellEnv;
let recoveryClock = systemClock;
let readInheritedEnv = () => mergeEnv(process.env);
type CapturePhase =
  | { kind: 'capturing' }
  | { kind: 'waiting'; cancel: () => void }
  | { kind: 'recovering' }
  | { kind: 'ready' | 'exhausted' | 'superseded' };
type CaptureRun = {
  id: number;
  phase: CapturePhase;
  controller: AbortController;
  shell: string | undefined;
  inherited: Env;
  env: Env;
  initial: ReturnType<typeof Promise.withResolvers<Env>>;
  completion: ReturnType<typeof Promise.withResolvers<Env>>;
  attempts: number;
};
let current: CaptureRun | undefined;
const githubFallbacks = new WeakMap<Env, Env>();

export function isShellEnvFallback(env: Env): boolean {
  return fallbackEnvs.has(env);
}

function ownsRun(run: CaptureRun): boolean {
  return current?.id === run.id && run.phase.kind !== 'superseded';
}

function scheduleRecovery(run: CaptureRun, delay: number): void {
  run.phase = { kind: 'waiting', cancel: recoveryClock.after(delay, () => {
    if (!ownsRun(run) || run.phase.kind !== 'waiting') return;
    run.phase = { kind: 'recovering' };
    run.attempts += 1;
    void captureRun(run);
  }) };
}

async function captureRun(run: CaptureRun): Promise<void> {
  const phase = run.phase.kind;
  if (!ownsRun(run) || (phase !== 'capturing' && phase !== 'recovering')) return;
  const recovering = phase === 'recovering';
  const captured = run.shell ? await captureUserEnv({
    shell: run.shell,
    inherited: run.inherited,
    signal: run.controller.signal,
    ...(recovering ? { timeoutMs: RECOVERY_TIMEOUT_MS, interactiveOnly: true } : {}),
  }).catch(() => undefined) : undefined;
  const env = mergeEnv(run.inherited, captured);
  const partial = run.shell !== undefined && (!captured || isShellEnvFallback(captured));
  if (partial) fallbackEnvs.add(env);
  run.initial.resolve(env);
  if (!ownsRun(run) || run.phase.kind !== phase) return;
  if (!recovering || !partial) {
    run.env = env;
    settled = env;
  }
  if (!partial) {
    run.phase = { kind: 'ready' };
    run.completion.resolve(run.env);
  } else if (run.attempts === MAX_CAPTURE_RETRIES) {
    run.phase = { kind: 'exhausted' };
    run.completion.resolve(run.env);
  } else {
    if (!recovering && !captured) logger.warn('could not resolve the login-shell environment; using the inherited environment', { shell: run.shell });
    scheduleRecovery(run, recovering ? CAPTURE_RETRY_MS * 2 ** (run.attempts - 1) : 0);
  }
}

export function userEnv(): Promise<Env> {
  if (!current) {
    const inherited = readInheritedEnv();
    const run: CaptureRun = {
      id: ++generation, phase: { kind: 'capturing' }, controller: new AbortController(), shell: loginShell(),
      inherited, env: inherited, initial: Promise.withResolvers<Env>(), completion: Promise.withResolvers<Env>(), attempts: 0,
    };
    current = run;
    void captureRun(run);
  }
  return current.phase.kind === 'capturing' ? current.initial.promise : Promise.resolve(current.env);
}

export async function resolvedUserEnv(): Promise<Env> {
  for (;;) {
    await userEnv();
    const run = current!;
    const env = await run.completion.promise;
    if (ownsRun(run)) return env;
  }
}

export async function githubCliEnv(): Promise<Env> {
  const base = await userEnv();
  if (!isMac() || !isShellEnvFallback(base)) return base;
  let env = githubFallbacks.get(base);
  if (!env) {
    env = mergeEnv(base);
    env['PATH'] = [...new Set([...(env['PATH'] ?? '').split(':').filter(Boolean), '/opt/homebrew/bin', '/usr/local/bin'])].join(':');
    fallbackEnvs.add(env);
    githubFallbacks.set(base, env);
  }
  return env;
}

function supersedeRun(): void {
  const run = current;
  if (!run) return;
  if (run.phase.kind === 'waiting') run.phase.cancel();
  run.phase = { kind: 'superseded' };
  run.controller.abort();
  run.completion.resolve(run.env);
  current = undefined;
}

export function refreshUserEnv(): Promise<Env> {
  supersedeRun();
  return userEnv();
}

/** For the agent host, which builds `query()` options synchronously; registering a project already awaited `userEnv()`. */
export function userEnvSync(): Env | undefined {
  return settled;
}

/** Not awaited: `userEnv()` orders the spawns, and a shell probe blocking startup is the worse bug. */
export function primeUserEnv(): void {
  void userEnv();
}

export function resetUserEnvForTests(
  capture: typeof captureShellEnv = captureShellEnv,
  clock: DeadlineClock = systemClock,
  inherited: () => Env = () => mergeEnv(process.env),
): void {
  supersedeRun();
  settled = undefined;
  captureUserEnv = capture;
  recoveryClock = clock;
  readInheritedEnv = inherited;
}
