import { existsSync } from 'node:fs';
import { handle } from '../ipc/bridge.js';
import {
  IPC_INVOKE,
  type GitCadenceTrigger,
  type GitMeasurement,
  type GitMeasureTrigger,
  type GitPillDefaultsPatch,
  type GitSnapshotRow,
  type GitStatusChange,
  type GitStatusList,
  isInPlaceWorkspace,
} from '@studio/events';
import { KILL_GRACE_MS } from '../env/cli.js';
import { knownProject, listWorkspaces, normalizePath, type ProjectRecord } from '../workspace/store.js';
import { readGitPillDefaults, writeGitPillDefaults } from './defaults.js';
import { GH_TIMEOUT_MS } from './gh.js';
import { emptyMeasurement, measure as realMeasure, type MeasureOutcome } from './measure.js';
import { forgetGitStatusRow, reopenGitStatusRow, gitStatusProjectGeneration, gitStatusRowFor, listGitStatusRows, writeGitStatusRow } from './store.js';
import type { GithubBackend, GithubIdentity } from '../github-import/backend.js';
import { hasGithubStatusReads, readGithubIdentity } from './github/account-reader.js';
import { log } from '../log/index.js';
import { capture, resolveWorkspaceTelemetryProperties } from '../telemetry/index.js';
import { gitStateProperties, type GitStateReader } from '../telemetry/git-state.js';

const logger = log('git-status');

export const MEASURE_DEADLINE_MS = 180_000;
const SETTLE_BACKSTOP_MS = GH_TIMEOUT_MS + KILL_GRACE_MS;
/** How many projects a connection change re-reads at once. */
const REFRESH_LANES = 4;

export interface GitStatusHostDeps {
  emit(change: GitStatusChange): void;
  onApplied?(worktreePath: string, row: GitSnapshotRow): void;
  measure?: typeof realMeasure;
  now?: () => Date;
  deadlineMs?: number;
  backstopMs?: number;
  refreshLanes?: number;
  backend?: () => GithubBackend | undefined;
}

interface GitCheckOptions {
  trigger: GitCadenceTrigger;
  fetch: boolean;
}

interface RunRequest {
  trigger: GitMeasureTrigger;
  fetch: boolean;
}

export interface GitStatusHost {
  opened(worktreePath: string): Promise<void>;
  turnEnded(worktreePath: string, requestId?: string): Promise<void>;
  check(worktreePath: string, opts: GitCheckOptions): Promise<void>;
  list(): GitStatusList;
  invalidateEveryProject(): Promise<void>;
  /** Re-reads every project only when the live connection is not the one the saved rows were measured for. */
  refreshForConnection(identity?: GithubIdentity): Promise<void>;
}

interface Pending {
  generation: number;
  trigger: GitMeasureTrigger;
  fetch: boolean;
  requestedAt?: string;
  waiters: Array<() => void>;
}

interface Runner {
  /** Which start owns the lane: an older flight neither applies its result nor frees the lane. */
  seq: number;
  inFlight?: Promise<void>;
  flightGeneration?: number;
  pending?: Pending;
}

interface Flight {
  done: Promise<void>;
  settled: Promise<void>;
}

interface MeasurableProject {
  worktreePath: string;
  baseBranch: string;
}

/** A Project shown in place is the person's own repository: no status read or fetch writes into its `.git` (ONL-3462). */
function measuredRecord(worktreePath: string): ProjectRecord | undefined {
  const known = knownProject(worktreePath);
  return known === undefined || isInPlaceWorkspace(known) ? undefined : known;
}

/** Every project a measurement can run in: registered, and still on disk. */
function measurableProjects(): MeasurableProject[] {
  const projects: MeasurableProject[] = [];
  for (const workspace of listWorkspaces()) {
    for (const project of workspace.projects) {
      const known = measuredRecord(project.workspacePath);
      if (project.missing || known === undefined) continue;
      projects.push({ worktreePath: project.workspacePath, baseBranch: known.baseBranch });
    }
  }
  return projects;
}

const DEADLINE = Symbol('deadline');

const finished = (): Flight => ({ done: Promise.resolve(), settled: Promise.resolve() });

/** What a measurement that did not finish keeps from the row before it. */
function borrowFromPrevious(measurement: GitMeasurement, kept: GitMeasurement, via: GitStateReader | undefined): void {
  if (!measurement.ghAuthed) {
    measurement.ghAuthed = kept.ghAuthed;
    if (kept.ghAccount !== undefined) measurement.ghAccount = kept.ghAccount;
    if (kept.connectionAccount !== undefined) measurement.connectionAccount = kept.connectionAccount;
    if (kept.connectionMeasured === true) measurement.connectionMeasured = true;
  }
  // Only the reader that failed establishes no permission, so this pass borrows none; one that is borrowed brings the reason it was measured with.
  if (measurement.access === 'unknown' && !(via === 'account' && measurement.githubReadFailure !== undefined)) {
    measurement.access = kept.access;
    if (kept.accessReason !== undefined) measurement.accessReason = kept.accessReason;
  }
  if (measurement.pr === undefined && kept.pr !== undefined) {
    measurement.pr = kept.pr;
    // Only a base this pass did not measure brings its counts along; against the same base the fresh ones are newer (ONL-2411).
    if (kept.baseBranch !== measurement.baseBranch) {
      measurement.baseBranch = kept.baseBranch;
      measurement.baseExists = kept.baseExists;
      measurement.ahead = kept.ahead;
      measurement.behind = kept.behind;
    }
  }
}

function guarded(what: string, act: () => void): void {
  try {
    act();
  } catch (err) {
    logger.error(what, { error: err });
  }
}

export function createGitStatusHost(deps: GitStatusHostDeps): GitStatusHost {
  const measure = deps.measure ?? ((path, options) => realMeasure(path, options, { backend: deps.backend?.() }));
  const now = deps.now ?? (() => new Date());
  const deadlineMs = deps.deadlineMs ?? MEASURE_DEADLINE_MS;
  const backstopMs = deps.backstopMs ?? SETTLE_BACKSTOP_MS;
  const refreshLanes = deps.refreshLanes ?? REFRESH_LANES;
  const runners = new Map<string, Runner>();

  const apply = (
    worktreePath: string,
    trigger: GitMeasureTrigger,
    stamps: { measuredAt: string; startedAt: string },
    baseBranch: string,
    outcome: MeasureOutcome | undefined,
  ): void => {
    const { measuredAt, startedAt } = stamps;
    const previous = gitStatusRowFor(worktreePath);
    let row: GitSnapshotRow;
    if (outcome === undefined) {
      row = {
        measurement: previous?.measurement ?? emptyMeasurement(baseBranch, false),
        ...(previous?.invalidated ? { invalidated: true } : {}),
        measuredAt,
        ...(previous?.fetchedAt === undefined ? {} : { fetchedAt: previous.fetchedAt }),
        trigger,
        stale: true,
      };
    } else {
      const measurement = { ...outcome.measurement };
      if (measurement.partial && previous !== undefined) borrowFromPrevious(measurement, previous.measurement, outcome.via);
      const fetchedAt = outcome.fetched === true ? startedAt : previous?.fetchedAt;
      row = {
        measurement,
        measuredAt,
        ...(fetchedAt === undefined ? {} : { fetchedAt }),
        trigger,
        stale: outcome.fetched === false || measurement.partial === true,
      };
    }
    guarded('could not persist the row', () => writeGitStatusRow(worktreePath, row));
    guarded('emit threw', () => deps.emit({ worktreePath, row }));
    guarded('onApplied threw', () => deps.onApplied?.(worktreePath, row));
    guarded('telemetry threw', () => {
      const workspaceProperties = resolveWorkspaceTelemetryProperties(worktreePath);
      if (workspaceProperties !== undefined) capture('git_state_measured', {
        ...workspaceProperties,
        ...gitStateProperties(outcome?.measurement, trigger, outcome?.fetched, outcome?.via),
      });
    });
  };

  const run = (
    runner: Runner,
    worktreePath: string,
    trigger: GitMeasureTrigger,
    fetch: boolean,
    baseBranch: string | undefined,
    requestedAt: string | undefined,
    generation: number,
    seq: number,
  ): Flight => {
    if (baseBranch === undefined) return finished();
    const startedAt = now().toISOString();
    const measuredAt = requestedAt ?? startedAt;
    const applyIfCurrent = (outcome: MeasureOutcome | undefined): void => {
      if (seq === runner.seq && generation === gitStatusProjectGeneration(worktreePath)) {
        apply(worktreePath, trigger, { measuredAt, startedAt }, baseBranch, outcome);
      }
    };

    if (!existsSync(worktreePath)) {
      applyIfCurrent(undefined);
      return finished();
    }

    let abandoned = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<typeof DEADLINE>((resolve) => {
      timer = setTimeout(() => {
        abandoned = true;
        resolve(DEADLINE);
      }, deadlineMs);
    });
    const outcome = measure(worktreePath, { baseBranch, fetch }).then(
      (value) => value,
      () => undefined,
    );
    const done = Promise.race([outcome, deadline]).then((result) => {
      if (timer !== undefined) clearTimeout(timer);
      applyIfCurrent(result === DEADLINE ? undefined : result);
    });
    const settled = outcome.then((late) => {
      if (abandoned && late !== undefined) applyIfCurrent(late);
    });
    return { done, settled };
  };

  const start = (
    runner: Runner,
    worktreePath: string,
    trigger: GitMeasureTrigger,
    fetch: boolean,
    baseBranch: string | undefined,
    requestedAt?: string,
  ): Promise<void> => {
    const generation = gitStatusProjectGeneration(worktreePath);
    const seq = ++runner.seq;
    runner.flightGeneration = generation;
    const { done, settled } = run(runner, worktreePath, trigger, fetch, baseBranch, requestedAt, generation, seq);
    let backstop: ReturnType<typeof setTimeout> | undefined;
    const ceiling = new Promise<void>((resolve) => {
      backstop = setTimeout(resolve, deadlineMs + backstopMs);
    });
    runner.inFlight = Promise.race([settled, ceiling]).finally(() => {
      if (backstop !== undefined) clearTimeout(backstop);
      // A flight the lane has moved past neither frees it nor promotes what is parked behind the flight that holds it.
      if (runner.seq !== seq) return;
      runner.inFlight = undefined;
      runner.flightGeneration = undefined;
      const pending = runner.pending;
      if (pending === undefined) return;
      runner.pending = undefined;
      if (pending.generation !== gitStatusProjectGeneration(worktreePath)) {
        for (const wake of pending.waiters) wake();
        return;
      }
      const trailing = start(runner, worktreePath, pending.trigger, pending.fetch, knownProject(worktreePath)?.baseBranch, pending.requestedAt);
      void trailing.catch((err: unknown) => logger.error('trailing measurement failed', { error: err })).finally(() => {
        for (const wake of pending.waiters) wake();
      });
    });
    return done;
  };

  const enqueue = (worktreePath: string, baseBranch: string | undefined, opts: RunRequest): Promise<void> => {
    const key = normalizePath(worktreePath);
    let runner = runners.get(key);
    if (runner === undefined) {
      runner = { seq: 0 };
      runners.set(key, runner);
    }
    if (runner.inFlight === undefined) return start(runner, worktreePath, opts.trigger, opts.fetch, baseBranch);

    const generation = gitStatusProjectGeneration(worktreePath);
    if (runner.pending !== undefined && runner.pending.generation !== generation) {
      for (const wake of runner.pending.waiters) wake();
      runner.pending = undefined;
    }
    // The in-flight pass measured a project the generation has moved past, so its answer is already discarded: this one starts now.
    if (runner.flightGeneration !== generation) return start(runner, worktreePath, opts.trigger, opts.fetch, baseBranch);
    const pending = (runner.pending ??= { generation, trigger: opts.trigger, fetch: false, waiters: [] });
    if (opts.trigger === 'turn-end') {
      pending.trigger = 'turn-end';
      pending.requestedAt ??= now().toISOString();
    }
    pending.fetch ||= opts.fetch;
    return new Promise<void>((resolve) => {
      pending.waiters.push(resolve);
    });
  };

  const trigger = (worktreePath: string, opts: RunRequest): Promise<void> => {
    const known = measuredRecord(worktreePath);
    return known === undefined ? Promise.resolve() : enqueue(worktreePath, known.baseBranch, opts);
  };

  const invalidateEveryProject = async (projects = measurableProjects()): Promise<void> => {
    for (const { worktreePath, baseBranch } of projects) {
      forgetGitStatusRow(worktreePath);
      reopenGitStatusRow(worktreePath);
      const row: GitSnapshotRow = {
        invalidated: true, measurement: emptyMeasurement(baseBranch, true),
        measuredAt: now().toISOString(), trigger: 'focus', stale: true,
      };
      writeGitStatusRow(worktreePath, row);
      guarded('emit threw', () => deps.emit({ worktreePath, row }));
    }
    // Every project retires its facts at once, and they re-read a few at a time: one account change must not spend the whole shared GitHub budget (ONL-3371).
    const waiting = [...projects];
    const lanes = Array.from({ length: Math.min(refreshLanes, waiting.length) }, async () => {
      for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) {
        await trigger(next.worktreePath, { trigger: 'focus', fetch: false });
      }
    });
    await Promise.all(lanes);
  };

  let firstObservation = true;

  const connectionMoved = (identity: GithubIdentity, first: boolean, projects: MeasurableProject[]): boolean => {
    const rows = projects.map(({ worktreePath }) => gitStatusRowFor(worktreePath)).filter((row) => row !== undefined);
    // A quit cannot leave a skeleton behind: a row still invalidated when the app starts is re-read once.
    if (first && rows.some((row) => row.invalidated === true)) return true;
    const measuredFor = rows.map((row) => row.measurement.connectionAccount).filter((account) => account !== undefined);
    // A connection that measured a project without naming a login was blocked or signed out, so a live one is a different connection whatever it is called.
    const nameless = rows.some((row) => row.measurement.connectionMeasured === true && row.measurement.connectionAccount === undefined);
    if (measuredFor.length === 0 && !nameless) return false;
    if (identity.status === 'connected') {
      return nameless || measuredFor.some((account) => account.toLowerCase() !== identity.account.toLowerCase());
    }
    return identity.status === 'disconnected' || identity.status === 'reconnect';
  };

  return {
    opened: (worktreePath) => {
      const known = measuredRecord(worktreePath);
      if (known === undefined) return Promise.resolve();
      return enqueue(worktreePath, known.baseBranch, { trigger: 'open', fetch: true });
    },
    turnEnded: async (worktreePath, requestId) => {
      const generation = gitStatusProjectGeneration(worktreePath);
      await trigger(worktreePath, { trigger: 'turn-end', fetch: false });
      if (requestId === undefined) return;
      const row = gitStatusRowFor(worktreePath);
      if (row === undefined || row.invalidated || generation !== gitStatusProjectGeneration(worktreePath) || measuredRecord(worktreePath) === undefined) {
        throw new Error('Git status refresh was retired');
      }
      deps.emit({ worktreePath, row: { ...row, trigger: 'turn-end', requestIds: [requestId] } });
    },
    check: (worktreePath, opts) => trigger(worktreePath, opts),
    refreshForConnection: async (live) => {
      const backend = deps.backend?.();
      if (!hasGithubStatusReads(backend)) return;
      const first = firstObservation;
      firstObservation = false;
      const identity = live ?? await readGithubIdentity(backend);
      const projects = measurableProjects();
      if (!connectionMoved(identity, first, projects)) return;
      await invalidateEveryProject(projects);
    },
    invalidateEveryProject: () => invalidateEveryProject(),
    list: () => {
      const rows = listGitStatusRows();
      const list: GitStatusList = {};
      for (const summary of listWorkspaces()) {
        for (const project of summary.projects) {
          const row = rows[normalizePath(project.workspacePath)];
          if (row) list[project.workspacePath] = row;
        }
      }
      return list;
    },
  };
}

let host: GitStatusHost | undefined;

export function registerGitStatusHost(deps: GitStatusHostDeps): GitStatusHost {
  host = createGitStatusHost(deps);
  handle(IPC_INVOKE.listGitStatus, (): GitStatusList => host?.list() ?? {});
  handle(IPC_INVOKE.gitPillDefaults, () => readGitPillDefaults());
  handle(IPC_INVOKE.setGitPillDefault, (_event, patch: GitPillDefaultsPatch) =>
    writeGitPillDefaults(patch ?? {}),
  );
  return host;
}

export function gitStatusHost(): GitStatusHost | undefined {
  return host;
}
