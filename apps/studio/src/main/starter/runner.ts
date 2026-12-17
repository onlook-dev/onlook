import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { canonicalPath } from '../lib/canonical-path.js';
import { StarterFailure } from './failure.js';
import { holdPort, isPortFree, pickStarterPort, releasePorts } from './port.js';
import { READY_LINE_PATTERN, STARTER_RELOADED_LINE, STARTER_SERVER_FILE } from './scaffold.js';
import { log } from '../log/index.js';
import { terminateWindowsTree } from '../env/windows.js';
import { repeatWork, workActivity, type WorkActivity } from '../background-work/activity.js';
import { isWindows } from '../env/platform.js';
import { previewStderrTail, type PreviewDiagnostics } from '../telemetry/preview-diagnostics.js';

const logger = log('starter');

export interface StarterChildLike {
  readonly runtime?: 'wsl';
  readonly pid: number | undefined;
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  on(event: 'exit', listener: (code: number) => void): unknown;
  on(event: 'spawn', listener: () => void): unknown;
  kill(): boolean;
  postMessage(message: unknown): void;
}

interface StarterForkOptions {
  readonly cwd: string;
  /** Replaces the child's environment; the runner passes a complete one. */
  readonly env: Record<string, string>;
  readonly serviceName: string;
}

export type StarterFork = (modulePath: string, options: StarterForkOptions) => StarterChildLike;

export interface StarterTiming {
  readyMs: number;
  heartbeatMs: number;
  heartbeatWindowMs: number;
  killGraceMs: number;
}

export const DEFAULT_STARTER_TIMING: StarterTiming = {
  // 20s: the react starter's first `listen` runs Vite's optimizer cold; a dead child rejects at once regardless.
  readyMs: 20_000,
  heartbeatMs: 1_000,
  heartbeatWindowMs: 5_000,
  killGraceMs: 2_000,
};

export interface StarterRunnerDeps {
  fork: StarterFork;
  env: (cwd: string) => Promise<Record<string, string>>;
  pickPort?: (preferred?: number, holder?: object) => Promise<number>;
  occupiedRuntimePorts?: (cwd: string, preferred: number | undefined, signal: AbortSignal) => Promise<ReadonlySet<number>> | undefined;
  /** The script the child runs, always with the worktree as its cwd; the worktree's own `server.mjs` unless given. */
  modulePath?: (worktree: string) => string;
  /** Served with Studio's static server from outside the folder, so it carries no `server.mjs` of its own. */
  servedFromOutside?: (worktree: string) => boolean;
  timing?: Partial<StarterTiming>;
  log?: (line: string) => void;
  activity?: WorkActivity;
  diagnostics?: (cwd: string, measurement: Partial<PreviewDiagnostics>, reset?: boolean) => void;
  serverExited?: (cwd: string) => void;
}

export interface StarterRunner {
  onExit(listener: (cwd: string, port: number) => void): () => void;
  onReload(listener: (cwd: string, port: number) => void): () => void;
  spawn(worktree: string, preferred?: number): Promise<number>;
  stop(worktree: string): Promise<void>;
  portFor(worktree: string): number | undefined;
  pidFor(worktree: string): number | undefined;
  running(): readonly string[];
  isPresent(worktree: string): boolean;
  dispose(): void;
}

export const STARTER_SERVICE_PREFIX = 'studio-starter:';

interface Entry {
  child: StarterChildLike;
  port: number;
  exit: Promise<void>;
  stopping: boolean;
}

function tail(text: string, lines = 5): string {
  return text.trim().split('\n').slice(-lines).join('\n');
}

export function createStarterRunner(deps: StarterRunnerDeps): StarterRunner {
  const activity = deps.activity ?? workActivity;
  const timing: StarterTiming = { ...DEFAULT_STARTER_TIMING, ...deps.timing };
  const log = deps.log ?? ((line: string) => logger.info(line));
  const modulePathFor = deps.modulePath ?? ((worktree: string) => join(worktree, STARTER_SERVER_FILE));
  const entries = new Map<string, Entry>();
  const starting = new Map<string, { controller: AbortController; result: Promise<number> }>();
  const exitListeners = new Set<(cwd: string, port: number) => void>();
  const reloadListeners = new Set<(cwd: string, port: number) => void>();
  let disposed = false;

  const keyFor = canonicalPath;

  const kill = (entry: Entry): void => {
    if (entry.stopping) return;
    entry.stopping = true;
    if (entry.child.runtime === 'wsl') { entry.child.kill(); return; }
    const pid = entry.child.pid;
    if (isWindows() && pid !== undefined) {
      void terminateWindowsTree(pid).catch(() => entry.child.kill());
      return;
    }
    entry.child.kill();
    const escalate = setTimeout(() => {
      if (pid === undefined) return;
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }, timing.killGraceMs);
    escalate.unref();
    void entry.exit.finally(() => clearTimeout(escalate));
  };

  async function start(worktree: string, preferred: number | undefined, signal: AbortSignal): Promise<number> {
    if (disposed) throw new Error('starter runner is disposed');
    const key = keyFor(worktree);
    const running = entries.get(key);
    if (running) return running.port;
    if (!existsSync(join(key, STARTER_SERVER_FILE)) && deps.servedFromOutside?.(key) !== true) throw new Error(`no ${STARTER_SERVER_FILE} in ${worktree}`);

    const holder = {};
    const runtimeCheck = deps.occupiedRuntimePorts?.(key, preferred, signal);
    const occupied = runtimeCheck === undefined ? undefined : await runtimeCheck.catch(() => {
      signal.throwIfAborted();
      logger.warn('starter port check failed, using the host port check');
      return undefined;
    });
    signal.throwIfAborted();
    const port = await (deps.pickPort?.(preferred, holder) ?? pickStarterPort(preferred, async (candidate) => {
      signal.throwIfAborted();
      if (occupied?.has(candidate) || !await isPortFree(candidate)) return false;
      signal.throwIfAborted();
      return holdPort(candidate, holder);
    }));
    holdPort(port, holder);
    const measure = (patch: Partial<PreviewDiagnostics>, reset = false): void => {
      try { deps.diagnostics?.(key, patch, reset); }
      catch { logger.warn('starter analytics callback failed'); }
    };
    measure({ project_source: 'template', expected_port: port, port_occupied: null }, true);
    let spawnedAt = Date.now();
    let child: StarterChildLike;
    try {
      signal.throwIfAborted();
      const env = { ...(await deps.env(key)), PORT: String(port), STARTER_PARENT_PID: String(process.pid) };
      signal.throwIfAborted();
      spawnedAt = Date.now();
      child = deps.fork(modulePathFor(key), {
        cwd: key,
        env,
        serviceName: `${STARTER_SERVICE_PREFIX}${basename(key)}`,
      });
    } catch (error) {
      releasePorts(holder);
      throw error;
    }

    let stderr = '';
    let stdout = '';
    let exited = false;
    let exitCode: number | undefined;
    let readyPort: number | undefined;
    const exit = new Promise<void>((resolveExit) => {
      child.on('exit', (code) => {
        exited = true;
        exitCode = code;
        if (!entry.stopping) {
          measure({ cause: 'process_exited', process_exited: true, exit_code: code, stderr_tail: previewStderrTail(stderr), spawn_to_failure_ms: Date.now() - spawnedAt, actual_port: readyPort ?? null });
          if (readyPort !== undefined) {
            try { deps.serverExited?.(key); }
            catch { logger.warn('starter exit analytics callback failed'); }
          }
        }
        stopHeartbeat();
        releasePorts(holder);
        if (entries.get(key)?.child === child) {
          entries.delete(key);
          for (const listener of exitListeners) {
            try { listener(key, entry.port); } catch { logger.warn('starter exit listener failed'); }
          }
        }
        log(`exited (code ${String(code)})`);
        resolveExit();
      });
    });
    const entry: Entry = { child, port, exit, stopping: false };
    entries.set(key, entry);

    const beat = (): void => {
      try {
        child.postMessage({ type: 'heartbeat', windowMs: Math.max(timing.heartbeatWindowMs, timing.heartbeatMs * 5) * activity.multiplier() });
      } catch {
        // The channel closes with the child; `exit` clears the interval.
      }
    };
    const stopHeartbeat = repeatWork(() => { if (!exited) beat(); }, timing.heartbeatMs, activity);
    child.on('spawn', beat);

    // Drained for the life of the child: a full pipe blocks its next write.
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderr = tail(stderr + chunk, 20);
    });

    let unfinishedLine = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      const lines = (unfinishedLine + chunk).split('\n');
      const rest = lines.pop() ?? '';
      unfinishedLine = rest.length > STARTER_RELOADED_LINE.length ? `${rest.slice(0, STARTER_RELOADED_LINE.length)}\u0000` : rest;
      for (const line of lines) {
        if (line.trimEnd() !== STARTER_RELOADED_LINE || entries.get(key)?.child !== child) continue;
        for (const listener of reloadListeners) {
          try { listener(key, entry.port); } catch { logger.warn('starter reload listener failed'); }
        }
      }
    });

    const ready = new Promise<number>((resolveReady, reject) => {
      const timer = setTimeout(() => {
        fail(new StarterFailure('starter_never_ready', `starter gave no ready line within ${timing.readyMs}ms`));
      }, timing.readyMs);
      let settled = false;
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        measure({ cause: 'readiness_timeout', process_exited: exited, exit_code: exitCode ?? null, stderr_tail: previewStderrTail(stderr), spawn_to_failure_ms: Date.now() - spawnedAt });
        kill(entry);
        void exit.then(() => reject(error));
      };
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        if (settled) return;
        stdout += chunk;
        const match = READY_LINE_PATTERN.exec(stdout);
        if (!match) return;
        settled = true;
        clearTimeout(timer);
        const bound = Number(match[1]);
        readyPort = bound;
        measure({ actual_port: bound, reported_port: bound, process_exited: false, install_succeeded: true });
        entry.port = bound;
        holdPort(bound, holder);
        log(`ready on ${String(bound)}`);
        resolveReady(bound);
      });
      void exit.then(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(
          new StarterFailure(
            'starter_exited',
            `starter exited (code ${String(exitCode)}) before it was ready` +
              (stderr ? `: ${stderr}` : ''),
            exitCode,
          ),
        );
      });
    });
    return ready;
  }

  return {
    onExit(listener) { exitListeners.add(listener); return () => { exitListeners.delete(listener); }; },
    onReload(listener) { reloadListeners.add(listener); return () => { reloadListeners.delete(listener); }; },
    spawn(worktree, preferred) {
      const key = keyFor(worktree);
      const pending = starting.get(key);
      if (pending !== undefined) return pending.result;
      const controller = new AbortController();
      const result = start(worktree, preferred, controller.signal).finally(() => {
        if (starting.get(key)?.controller === controller) starting.delete(key);
      });
      starting.set(key, { controller, result });
      return result;
    },

    stop(worktree) {
      const key = keyFor(worktree);
      const entry = entries.get(key);
      if (!entry) {
        const pending = starting.get(key);
        starting.delete(key);
        pending?.controller.abort();
        return Promise.resolve();
      }
      kill(entry);
      return entry.exit;
    },

    portFor(worktree) {
      return entries.get(keyFor(worktree))?.port;
    },

    pidFor(worktree) {
      return entries.get(keyFor(worktree))?.child.pid;
    },

    running() {
      return [...new Set([...entries.keys(), ...starting.keys()])];
    },

    isPresent(worktree) {
      return existsSync(join(keyFor(worktree), STARTER_SERVER_FILE));
    },

    dispose() {
      exitListeners.clear();
      reloadListeners.clear();
      disposed = true;
      for (const { controller } of starting.values()) controller.abort();
      starting.clear();
      for (const entry of entries.values()) kill(entry);
      entries.clear();
    },
  };
}
