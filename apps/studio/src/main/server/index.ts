import { basename } from 'node:path';
import { on } from '../ipc/bridge.js';
import { projectKey } from '../project/key.js';
import { projectMap } from '../project/state.js';
import {
  DEFAULT_DEV_PORT,
  IPC_EMIT,
  IPC_SEND,
  isInPlaceWorkspace,
  originForPort,
  type RunIntent,
  type ServerBookState,
  type ServerEntryState,
  type ServerOwnership,
  type ServerPortMeasurement,
  type ServerState,
} from '@studio/events';
import { createReverifyMoveAuthor, createServerPortFollow, type PortMoveOutcome } from '../canvas/authors.js';
import { applyCanvasOps, canvasFrameAddresses } from '../canvas/index.js';
import { capture, resolveWorkspaceTelemetryProperties } from '../telemetry/index.js';
import type { WorkspaceTelemetryProperties } from '../telemetry/events.js';
import { recordPreviewSettlement } from '../telemetry/preview.js';
import { recordProjectPreviewDiagnostics } from '../workspace/preview-diagnostics.js';
import { newPreviewAttempt, previewDiagnostics } from '../telemetry/preview-diagnostics.js';
import { settleCreationPreview } from '../github-import/telemetry.js';
import {
  knownProject,
  registeredProject,
  servesPlainFolder,
  normalizePath,
  workspaceOrigin,
  workspaceRoot,
} from '../workspace/store.js';
import {
  blockedServerPorts,
  blockedPreviewFrames,
  capturePortMeasurement,
  createServerEntry,
  discriminatePortReport,
  entryForFolder,
  extendServerEntry,
  invalidatePortMeasurements,
  moveServerEntryPort,
  portHeldByOtherProject,
  portMeasurementInvalidator,
  recordPortMeasurement,
  removeServerEntry,
  serverBookEntries,
  setServerEntryOwnership,
  type PortListener,
  type ServerBookEntry,
} from './book.js';
import {
  DEFAULT_TIMING,
  ServerMachine,
  type FrameStateChange,
  type MonitorTiming,
} from './machine.js';
import { ServerMonitor, sleep } from './monitor.js';
import { installFrameHealthProofHook, removeFrameHealthProofHook } from './frame-health-proof.js';
import { noteStartIntent } from './start-intent.js';
import { resolveStarterDemand, type StarterDemandFacts } from './starter-demand.js';
import { noteServerStart, noteServerStop, serverWasStopped } from './user-stop.js';
import { views, workspaceOf } from '../tabs/views.js';
import { activeContents } from '../window/host.js';
import {
  attributeCwd,
  identifyListener,
  isContainerRuntime,
  verifiesFor,
  type AttributionRoots,
  type IdentifyListener,
  type ListenerIdentity,
} from './owner.js';
import { probePort } from './probe.js';
import { createKeyedQueue } from '../lib/keyed-queue.js';
import { log } from '../log/index.js';
import { projectSetupService } from '../project-setup/service.js';
import type { ProjectSetupService } from '../project-setup/runner.js';
import { canonicalPath } from '../lib/canonical-path.js';
import { signalTree } from '../env/child.js';
import { wslProject } from '../env/wsl.js';
import { signalWslListener } from '../env/wsl-processes.js';

const logger = log('server');

type Measured = Extract<ServerPortMeasurement, 'live' | 'dead' | 'stranger'>;

interface PortReading {
  measured: Measured;
  verified: boolean;
  identity?: ListenerIdentity;
  listenerFolder?: string;
  current(): boolean;
  listener?: PortListener;
  studioOwned?: boolean;
}

export interface StarterControl {
  onExit?(listener: (cwd: string, port: number) => void): () => void;
  portFor(worktreePath: string): number | undefined;
  running(): readonly string[];
  stop(worktreePath: string): Promise<void>;
  /** Byte-identical to Studio's template, not merely present; the runner's own `isPresent` is existence only. */
  isPresent(worktreePath: string): boolean;
  spawn(worktreePath: string, port?: number): Promise<number>;
}

export type AwaitRunningOutcome = 'running' | 'timed-out';

export interface ServerHostDeps {
  selectedProject?: () => string | undefined;
  setup?: Pick<ProjectSetupService, 'read' | 'run' | 'ownsPort' | 'serverIdsForPorts'> & Partial<Pick<ProjectSetupService, 'onExit' | 'watchesPort' | 'resolvePreview' | 'refreshPreviews'>>;
  emit(worktreePath: string, state: ServerBookState): void;
  frameAddresses?: (worktreePath: string) => Iterable<{ id: string; url: string }>;
  starter?: StarterControl;
  isBlankProject?: (worktreePath: string) => boolean;
  /** `worktreePath` must reach the author's own `apply()`: an unbound apply writes into the forward document (ONL-2226). */
  createPortFollow(worktreePath: string, folder: string): { observed(state: ServerState): void };
  /** Only `refused` says the frames stayed where they were; anything else reads as moved. */
  authorPortMove(
    fromPort: number,
    toPort: number,
    worktreePath: string,
  ): void | PortMoveOutcome | Promise<void | PortMoveOutcome>;
  attributionRoots(worktreePath: string): AttributionRoots;
  probe?: (port: number) => Promise<boolean>;
  identify?: IdentifyListener;
  signalProcess?: (pid: number, signal: NodeJS.Signals) => void | Promise<void>;
  delay?: (ms: number) => Promise<void>;
  timing?: Partial<MonitorTiming>;
  onFrameState?: (change: FrameStateChange & { worktreePath: string; folder: string; port?: number; wasLive: boolean }) => void;
  workspaceTelemetryPropertiesFor?: (worktreePath: string) => WorkspaceTelemetryProperties | undefined;
}

export type StarterStart = 'started' | 'stopped';

export interface ServerHost {
  refreshVisibility(): void;
  refreshPreview(worktreePath: string): void;
  openProject(worktreePath: string): Promise<void>;
  closeProject(onlyIf?: string): Promise<void>;
  deactivateProject(): Promise<void>;
  /** Any registered project, not only the active one, which is `closeProject`'s. */
  closeWorkspace(worktreePath: string): Promise<void>;
  report(
    worktreePath: string,
    folder: string,
    port: number | undefined,
    workspaceTelemetry?: WorkspaceTelemetryProperties,
    signal?: AbortSignal,
  ): Promise<void>;
  press(intent: RunIntent, worktree?: string): void;
  /** Spawns Studio's starter and reports its port, with the book reading `starterSpawning` until the report lands. Spawns nothing while the person's Stop holds. */
  startStarter(worktreePath: string, port?: number): Promise<StarterStart>;
  /**
   * Not a chain step: a chained awaiter holds every later report behind the bound.
   * `folder` names the entry `report` seated, so an older claim on the port from another folder cannot answer for it (ONL-3720).
   */
  awaitRunning(worktreePath: string, port: number, boundMs: number, folder?: string): Promise<AwaitRunningOutcome>;
  /** `open` is the view registry's set, never this host's registered set (ONL-2226). */
  stopStarterExcept(open: ReadonlySet<string>): void;
  retainStarter(worktreePath: string): () => void;
  turnStarted(worktreePath: string): void;
  turnEnded(worktreePath: string): void;
  snapshotFor(worktreePath: string): ServerBookState;
  dispose(): void;
}

/** `released` is the seat's last event: a torn-down seat measures nothing more, so a wait on it ends then (ONL-3720). */
type SeatEvent = { kind: 'measured'; state: ServerState } | { kind: 'released' };

interface Seat {
  monitor: ServerMonitor;
  /** Never `monitor.watch` directly: a stale `lastAnswer` labels a later silent port `stranger`. */
  watch: (port: number, workspaceTelemetry?: WorkspaceTelemetryProperties) => void;
  observers: Set<(event: SeatEvent) => void>;
}

type SeatsByEntry = Map<string, Seat>;

/** The one claimant a readiness wait follows, and the phase it starts in (ONL-3720). */
type RunningWait =
  | { phase: 'confirmed' }
  | { phase: 'watching'; seat: Seat }
  | { phase: 'unwatched' };

export function createServerHost(deps: ServerHostDeps): ServerHost {
  const probe = deps.probe ?? ((port: number) => probePort(port));
  const identify = deps.identify ?? identifyListener;
  const signalProcess = deps.signalProcess ?? signalTree;
  const delay = deps.delay ?? sleep;
  const timing: MonitorTiming = { ...DEFAULT_TIMING, ...deps.timing };
  const isBlankProject = deps.isBlankProject ?? isStarterServedProject;

  const workspaces = new Map<string, SeatsByEntry>();
  const registrations = projectMap<() => void>('server.monitors', {
    closes: true,
    dispose: (release) => release(),
  });
  const retainedStarters = new Set<string>();
  let activeWorktree: string | undefined;
  const childExited = (cwd: string, port: number): void => {
    for (const [worktree, seats] of workspaces) {
      if (normalizePath(worktree) !== normalizePath(cwd)) continue;
      for (const seat of seats.values()) if (seat.monitor.state?.port === port) seat.monitor.childExited();
    }
  };
  const exitSubscription = deps.starter?.onExit?.(childExited);
  const setupExitSubscription = deps.setup?.onExit?.(childExited);

  function sameProject(left: string | undefined, right: string | undefined): boolean {
    return left === right || (left !== undefined && right !== undefined && projectKey(left) === projectKey(right));
  }

  function registeredWorktree(worktree: string): string {
    if (workspaces.has(worktree)) return worktree;
    const key = projectKey(worktree);
    for (const path of workspaces.keys()) if (projectKey(path) === key) return path;
    return worktree;
  }

  const seatsFor = (worktree: string): SeatsByEntry | undefined => workspaces.get(registeredWorktree(worktree));

  function activate(worktree: string | undefined): void {
    activeWorktree = worktree === undefined ? undefined : registeredWorktree(worktree);
    for (const [path, seats] of workspaces) for (const seat of seats.values()) seat.monitor.setVisible(sameProject(path, activeWorktree));
  }
  const lanes = createKeyedQueue<string | undefined>();

  const pendings = new Map<string, ServerMachine>();
  const starterSpawns = new Map<string, number>();
  /** Signalled but not yet escalated: the 2s wait outlives a quit, which would leave the process on its port (ONL-2499). */
  const awaitingEscalation = new Map<string, () => void | Promise<void>>();

  function pendingFor(worktreePath: string): ServerMachine {
    const key = normalizePath(worktreePath);
    const existing = pendings.get(key);
    if (existing !== undefined) return existing;
    const machine = new ServerMachine({ emit: () => broadcastFor(worktreePath) });
    pendings.set(key, machine);
    return machine;
  }

  const pendingIfAny = (worktreePath: string): ServerMachine | undefined =>
    pendings.get(normalizePath(worktreePath));

  const chain = <T>(key: string | undefined, step: () => Promise<T>): Promise<T> => lanes.run(key === undefined ? undefined : projectKey(key), step);

  function toWire(entry: ReturnType<typeof serverBookEntries>[number], seats: SeatsByEntry | undefined): ServerEntryState {
    const state = seats?.get(entry.id)?.monitor.state;
    return {
      entryId: entry.id,
      folderName: basename(entry.folder),
      ownership: entry.ownership,
      status: state?.status ?? 'stopped',
      ...(state?.port === undefined ? {} : { port: state.port }),
      ports: entry.ports.map((p) => ({
        port: p.port,
        origin: originForPort(p.port),
        preview: p.preview,
        measured: p.measured,
        everLive: p.everLive,
        ...(p.listener === undefined ? {} : { listener: p.listener }),
      })),
      everMeasuredLive: entry.everMeasuredLive,
    };
  }

  function snapshotFor(worktreePath: string): ServerBookState {
    const seats = seatsFor(worktreePath);
    const entries = serverBookEntries(worktreePath, deps.setup?.resolvePreview);
    const key = normalizePath(worktreePath);
    const blockedPorts = blockedServerPorts(key, entries);
    const blockedFrames = blockedPreviewFrames(key, deps.frameAddresses?.(worktreePath) ?? []);
    return {
      entries: entries.map((entry) => toWire(entry, seats)),
      pending: pendingIfAny(worktreePath)?.current().status === 'starting',
      ...(starterSpawns.has(key) ? { starterSpawning: true } : {}),
      ...(blockedPorts === undefined ? {} : { blockedPorts }),
      ...(blockedFrames === undefined ? {} : { blockedPreviewFrames: blockedFrames }),
    };
  }

  function broadcastFor(worktreePath: string | undefined): void {
    if (worktreePath === undefined) return;
    deps.emit(worktreePath, snapshotFor(worktreePath));
  }

  function broadcastOpenBooks(): void {
    for (const worktreePath of workspaces.keys()) broadcastFor(worktreePath);
  }

  function recordMeasurement(...args: Parameters<typeof recordPortMeasurement>): void {
    if (recordPortMeasurement(...args)) broadcastOpenBooks();
  }

  /** An empty book, not the claims as stopped: unmeasured claims would offer Stop for nothing watched. */
  function broadcastClosed(worktreePath: string | undefined): void {
    if (worktreePath === undefined) return;
    deps.emit(worktreePath, { entries: [], pending: false });
  }

  function starterEntryTest(worktreePath: string): (folder: string) => boolean {
    const worktreeKey = normalizePath(worktreePath);
    return (folder) =>
      deps.starter?.portFor(worktreePath) !== undefined && normalizePath(folder) === worktreeKey;
  }

  async function awaitPortSilent(port: number): Promise<boolean> {
    for (let attempt = 0; attempt < timing.stopAttempts; attempt += 1) {
      if (!(await probe(port))) return true;
      await delay(timing.stoppingMs);
    }
    return false;
  }

  /** The one way a seat stops: `monitor.stop(false)` announces nothing, so a wait on it only ends here (ONL-3720). */
  function releaseSeat(seat: Seat): void {
    seat.monitor.stop(false);
    for (const observer of seat.observers) observer({ kind: 'released' });
    seat.observers.clear();
  }

  function teardownSlot(seats: SeatsByEntry): void {
    for (const seat of seats.values()) releaseSeat(seat);
    seats.clear();
  }

  // Called inside a chain step; going through `closeWorkspace` re-enters the same lane and deadlocks.
  function teardownRegisteredWorkspace(worktreePath: string): void {
    registrations.delete(projectKey(worktreePath));
    invalidatePortMeasurements(worktreePath);
    const registered = registeredWorktree(worktreePath);
    const seats = workspaces.get(registered);
    if (seats !== undefined) {
      teardownSlot(seats);
      workspaces.delete(registered);
    }
    broadcastOpenBooks();
  }

  async function retireStarterFor(worktreePath: string, reported: number): Promise<void> {
    const starter = deps.starter;
    if (starter === undefined) return;
    const runningPort = starter.portFor(worktreePath);
    if (runningPort === reported) return;
    const entry = studioStarterEntry(worktreePath);
    const starterPort = runningPort ?? entry?.ports.at(-1)?.port;
    if (starterPort === undefined || starterPort === reported) return;
    if (runningPort !== undefined) {
      await starter.stop(worktreePath);
      if (!(await awaitPortSilent(starterPort))) {
        logger.error('starter port still answers after stop; frames stay put and the report is handled as an extend', { port: starterPort });
        return;
      }
    }
    if (entry !== undefined) {
      // Seat first: a monitor on a removed entry re-emits a phantom on its next transition.
      const seats = seatsFor(worktreePath);
      const seat = seats?.get(entry.id);
      if (seat !== undefined) releaseSeat(seat);
      seats?.delete(entry.id);
      recordMeasurement(worktreePath, entry.id, starterPort, 'dead');
    }
    await deps.authorPortMove(starterPort, reported, worktreePath);
    if (entry !== undefined) removeServerEntry(worktreePath, entry.id);
  }

  async function measure(port: number, folder: string, worktreePath: string): Promise<PortReading> {
    const current = capturePortMeasurement(port);
    const answered = await probe(port);
    if (!answered) return { measured: 'dead', verified: false, current };
    const identity = await identify(port, { workspacePath: worktreePath }).catch((): undefined => undefined);
    let listenerFolder: string | undefined;
    const ownership = verifiesFor(identity, folder, worktreePath, (canonical) => { listenerFolder = canonical; });
    if (ownership !== 'foreign') return {
      measured: 'live', verified: ownership === 'ours', current,
      ...(identity === undefined ? {} : { identity }),
      ...(listenerFolder === undefined ? {} : { listenerFolder }),
    };
    if (isContainerRuntime(identity?.command)) return { measured: 'stranger', listener: 'container', verified: false, current };
    return {
      measured: 'stranger',
      verified: false,
      current,
      studioOwned: attributeCwd(identity?.cwd, deps.attributionRoots(worktreePath)) === 'agent-started',
    };
  }

  function seatFor(worktreePath: string, seats: SeatsByEntry, entry: ServerBookEntry): Seat {
    const existing = seats.get(entry.id);
    if (existing) return existing;

    const portFollow = deps.createPortFollow(worktreePath, entry.folder);
    const roots = deps.attributionRoots(worktreePath);
    const isStarterEntry = starterEntryTest(worktreePath);
    let watchedPort: number | undefined;
    let wasLive = false;
    let lastAnswer: ServerOwnership | undefined;
    let lastIdentity: ListenerIdentity | undefined;
    let lastListenerFolder: string | undefined;
    let currentMeasurement = () => false;
    const monitor = new ServerMonitor({
      owned: () => (deps.starter?.onExit !== undefined && deps.starter.portFor(worktreePath) === watchedPort) ||
        (watchedPort !== undefined && deps.setup?.watchesPort?.(worktreePath, watchedPort) === true),
      ...(deps.timing === undefined ? {} : { timing: deps.timing }),
      ...(deps.delay === undefined ? {} : { delay: deps.delay }),
      probe: (port) => {
        currentMeasurement = capturePortMeasurement(port);
        lastAnswer = undefined;
        lastIdentity = undefined;
        lastListenerFolder = undefined;
        return probe(port);
      },
      identify,
      adjudicate: (identity: ListenerIdentity | undefined) => {
        const answer = verifiesFor(identity, entry.folder, worktreePath, (canonical) => { lastListenerFolder = canonical; });
        lastAnswer = answer;
        lastIdentity = identity;
        if (answer === 'ours' && isStarterEntry(entry.folder)) {
          setServerEntryOwnership(worktreePath, entry.id, 'studio-started');
        } else if (answer === 'ours' && identity?.cwd !== undefined) {
          const attribution = attributeCwd(identity.cwd, roots);
          if (attribution !== 'unknown') {
            setServerEntryOwnership(worktreePath, entry.id, attribution);
          }
        }
        return answer;
      },
      emit: (state) => {
        if (state.port !== undefined) watchedPort = state.port;
        if (state.status === 'running' && state.port !== undefined) {
          recordMeasurement(worktreePath, entry.id, state.port, 'live', undefined, {
            verified: lastAnswer === 'ours', current: currentMeasurement,
            ...(lastIdentity === undefined ? {} : { identity: lastIdentity }),
            ...(lastListenerFolder === undefined ? {} : { listenerFolder: lastListenerFolder }),
          });
        } else if (state.status === 'stopped' && watchedPort !== undefined) {
          const stranger = lastAnswer === 'foreign';
          recordMeasurement(
            worktreePath,
            entry.id,
            watchedPort,
            stranger ? 'stranger' : 'dead',
            stranger && isContainerRuntime(lastIdentity?.command) ? 'container' : undefined,
            { verified: false, current: currentMeasurement },
          );
        }
        portFollow.observed(state);
        broadcastFor(worktreePath);
        for (const observer of seat.observers) observer({ kind: 'measured', state });
      },
      ...(deps.onFrameState === undefined ? {} : { onFrameState: (change) => {
        wasLive ||= change.state === 'live';
        deps.onFrameState?.({ ...change, worktreePath, folder: entry.folder, wasLive, ...(watchedPort === undefined ? {} : { port: watchedPort }) });
      } }),
    });
    const seat: Seat = {
      monitor,
      watch: (port, workspaceTelemetry) => {
        lastAnswer = undefined;
        lastIdentity = undefined;
        lastListenerFolder = undefined;
        watchedPort = port;
        wasLive = false;
        monitor.watch(port, workspaceTelemetry);
      },
      observers: new Set(),
    };
    seats.set(entry.id, seat);
    monitor.setVisible(sameProject(worktreePath, activeWorktree));
    return seat;
  }

  /** Named by folder, never by port: several folders of one project can claim a port, and only one of them is watching it (ONL-3720). */
  function runningWait(worktreePath: string, port: number, folder?: string): RunningWait {
    const seats = seatsFor(worktreePath);
    const entry = folder === undefined
      ? serverBookEntries(worktreePath).find((candidate) => candidate.ports.some((claim) => claim.port === port))
      : entryForFolder(worktreePath, folder);
    const seat = entry === undefined || seats === undefined ? undefined : seats.get(entry.id);
    if (seat === undefined) return { phase: 'unwatched' };
    const state = seat.monitor.state;
    return state?.status === 'running' && state.port === port
      ? { phase: 'confirmed' }
      : { phase: 'watching', seat };
  }

  function settledRunningWait(port: number, outcome: AwaitRunningOutcome): AwaitRunningOutcome {
    logger.info('readiness wait settled', { port, outcome });
    return outcome;
  }

  function report(
    worktreePath: string,
    folder: string,
    port: number | undefined,
    workspaceTelemetry?: WorkspaceTelemetryProperties,
    signal?: AbortSignal,
  ): Promise<void> {
    return chain(worktreePath, async () => {
      if (signal?.aborted) return;
      const seatsAtStart = seatsFor(worktreePath);
      const reported = port ?? DEFAULT_DEV_PORT;
      await retireStarterFor(worktreePath, reported);
      if (signal?.aborted) return;
      const known = entryForFolder(worktreePath, folder);

      let entry: ServerBookEntry;
      if (known === undefined) {
        entry = createServerEntry(worktreePath, {
          folder,
          port: reported,
          ownership: starterEntryTest(worktreePath)(folder)
            ? 'studio-started'
            : attributeCwd(folder, deps.attributionRoots(worktreePath)),
        });
      } else {
        const measurements = new Map(
          await Promise.all(
            known.ports.map(async (claimed) => {
              const measurement = await measure(claimed.port, known.folder, worktreePath);
              if (measurement.current() && !signal?.aborted && (seatsAtStart === undefined || seatsFor(worktreePath) === seatsAtStart)) {
                recordMeasurement(worktreePath, known.id, claimed.port, measurement.measured, measurement.listener, {
                  ...measurement,
                  verified: seatsAtStart !== undefined && measurement.verified,
                });
                return [claimed.port, { ...measurement, current: capturePortMeasurement(claimed.port) }] as const;
              }
              return [claimed.port, measurement] as const;
            }),
          ),
        );
        const reading = discriminatePortReport(
          known.ports.map((p) => p.port),
          reported,
          new Map((entryForFolder(worktreePath, folder) ?? known).ports.map((claimed) => [claimed.port, claimed.measured])),
        );
        if (reading.kind === 'extend') {
          extendServerEntry(worktreePath, known.id, reported);
        } else if (reading.kind === 'move') {
          const move = (): void =>
            moveServerEntryPort(worktreePath, known.id, { from: reading.deadPort, to: reported });
          const prior = measurements.get(reading.deadPort);
          const studioOwned = prior?.current() === true
            ? prior.studioOwned === true
            : portHeldByOtherProject(worktreePath, originForPort(reading.deadPort));
          if (studioOwned) {
            // Frames leave before the entry stops claiming the old port: another Project answers
            // there, and an unclaimed port mounts that Project's page (ONL-3287).
            if ((await deps.authorPortMove(reading.deadPort, reported, worktreePath)) !== 'refused') {
              move();
            }
            // A refused move leaves the frames on the old port, and the entry claiming it, so they stay covered.
          } else {
            move();
            if (reading.pairedMeasurement === 'dead') {
              await deps.authorPortMove(reading.deadPort, reported, worktreePath);
            }
          }
        }
        entry = entryForFolder(worktreePath, folder) ?? known;
      }

      if (signal?.aborted || seatsAtStart === undefined || seatsFor(worktreePath) !== seatsAtStart) return;
      seatFor(worktreePath, seatsAtStart, entry).watch(reported, workspaceTelemetry);
      pendingIfAny(worktreePath)?.reset(false);
      broadcastFor(worktreePath);
    });
  }

  async function startStarter(worktreePath: string, port?: number): Promise<StarterStart> {
    const starter = deps.starter;
    if (starter === undefined) return 'started';
    const stoppedAt = (at: number | undefined): boolean => at === undefined ? serverWasStopped(worktreePath) : serverWasStopped(worktreePath, [{ folder: worktreePath, port: at }]);
    if (stoppedAt(port ?? previousStarterPort(worktreePath))) return 'stopped';
    const key = normalizePath(worktreePath);
    starterSpawns.set(key, (starterSpawns.get(key) ?? 0) + 1);
    broadcastFor(worktreePath);
    try {
      const spawned = await starter.spawn(worktreePath, port);
      if (stoppedAt(spawned)) {
        await starter.stop(worktreePath);
        return 'stopped';
      }
      await report(worktreePath, worktreePath, spawned, resolveWorkspaceTelemetryProperties(worktreePath));
      return 'started';
    } finally {
      const left = (starterSpawns.get(key) ?? 1) - 1;
      if (left > 0) starterSpawns.set(key, left);
      else starterSpawns.delete(key);
      broadcastFor(worktreePath);
    }
  }

  return {
    refreshVisibility: () => activate(deps.selectedProject?.()),
    refreshPreview: (worktreePath) => {
      broadcastOpenBooks();
      if (!workspaces.has(registeredWorktree(worktreePath))) broadcastFor(worktreePath);
    },

    openProject: (worktreePath) =>
      chain(worktreePath, async () => {
        deps.setup?.refreshPreviews?.(worktreePath);
        const existing = seatsFor(worktreePath);
        if (existing !== undefined) {
          activate(deps.selectedProject === undefined ? worktreePath : deps.selectedProject());
          broadcastFor(registeredWorktree(worktreePath));
          return;
        }

        const seats: SeatsByEntry = new Map();
        workspaces.set(worktreePath, seats);
        registrations.set(projectKey(worktreePath), () => {
          teardownRegisteredWorkspace(worktreePath);
          pendings.delete(normalizePath(worktreePath));
          if (sameProject(activeWorktree, worktreePath)) activeWorktree = undefined;
        });
        activate(deps.selectedProject === undefined ? worktreePath : deps.selectedProject());
        pendingIfAny(worktreePath)?.reset(false);

        await Promise.all(
          serverBookEntries(worktreePath).map(async (entry) => {
            try {
              let livePort: number | undefined;
              for (const claimed of entry.ports) {
                const reading = await measure(claimed.port, entry.folder, worktreePath);
                if (seatsFor(worktreePath) !== seats) return;
                recordMeasurement(
                  worktreePath,
                  entry.id,
                  claimed.port,
                  reading.measured,
                  reading.listener,
                  reading,
                );
                livePort ??= reading.measured === 'live' ? claimed.port : undefined;
              }
              if (livePort !== undefined) {
                seatFor(worktreePath, seats, entry).watch(
                  livePort,
                  deps.workspaceTelemetryPropertiesFor?.(worktreePath),
                );
              }
            } catch (err) {
              logger.error('re-verify failed for entry', { entry_id: entry.id, error: err });
            }
          }),
        );
        if (seatsFor(worktreePath) !== seats) return;
        broadcastFor(worktreePath);
      }),

    closeWorkspace: (worktreePath) =>
      chain(worktreePath, async () => {
        try {
          await deps.setup?.run(worktreePath, { action: 'stop' });
        } catch (error) {
          logger.error('setup stop rejected during workspace close', { error: String(error) });
        } finally {
          teardownRegisteredWorkspace(worktreePath);
        }
      }),

    closeProject(onlyIf) {
      const target = activeWorktree === undefined ? undefined : registeredWorktree(activeWorktree);
      if (target === undefined) {
        return chain(undefined, async () => undefined);
      }
      if (onlyIf !== undefined && !sameProject(onlyIf, target)) return Promise.resolve();
      return chain(target, async () => {
        if (!sameProject(activeWorktree, target)) return;
        if (deps.selectedProject !== undefined && !sameProject(deps.selectedProject(), target)) return;
        try {
          await deps.setup?.run(target, { action: 'stop' });
        } catch (error) {
          logger.error('setup stop rejected during project close', { error: String(error) });
        } finally {
          teardownRegisteredWorkspace(target);
          if (sameProject(activeWorktree, target)) activeWorktree = undefined;
          pendings.delete(normalizePath(target));
          broadcastClosed(target);
        }
      });
    },

    deactivateProject() {
      const target = activeWorktree === undefined ? undefined : registeredWorktree(activeWorktree);
      return chain(target, async () => {
        if (!sameProject(activeWorktree, target)) return;
        activate(deps.selectedProject?.());
        broadcastFor(target);
      });
    },

    report,

    startStarter,

    press(intent, askingWorktree) {
      const starter = deps.starter;
      const worktree = askingWorktree ?? activeWorktree;
      if (worktree === undefined) return;
      const requested = intent.entryIds ?? (intent.entryId === undefined ? undefined : [intent.entryId]);
      const entries = serverBookEntries(worktree);
      const selectedEntries = entries.filter((entry) => requested === undefined || requested.includes(entry.id));
      const runtimePorts = new Set(selectedEntries.flatMap((entry) => entry.ports.filter((port) => deps.setup?.ownsPort(worktree, port.port)).map((port) => port.port)));
      const setup = deps.setup;
      const saved = setup?.read(worktree).saved;
      const selectedFolders = requested === undefined ? undefined : selectedEntries.map((entry) => canonicalPath(entry.folder));
      const selectedPorts = selectedEntries.flatMap((entry) => entry.ports.map((port) => port.port));
      if (intent.press === 'stop') {
        noteServerStop(worktree, selectedFolders, selectedPorts);
      } else {
        const coversProject = selectedFolders !== undefined && selectedEntries.length > 0 &&
          selectedEntries.length === entries.length &&
          (saved?.definition.servers.every((server) => selectedFolders.includes(canonicalPath(`${worktree}/${server.cwd}`))) ?? true);
        noteServerStart(worktree, selectedFolders, selectedPorts, coversProject);
      }
      if (setup !== undefined && saved) {
        const serverIds = selectedFolders === undefined ? undefined : intent.press === 'stop'
          ? setup.serverIdsForPorts(worktree, [...runtimePorts])
          : saved.definition.servers.filter((server) => selectedFolders.includes(canonicalPath(`${worktree}/${server.cwd}`))).map((server) => server.id);
        if (serverIds?.length !== 0) {
          void setup.run(worktree, { action: intent.press, ...(serverIds ? { serverIds } : {}) }).catch(() => {
            logger.error('saved setup control failed');
          });
        }
        if (intent.press === 'start') return;
      }
      if (intent.press === 'start') {
        const answer = resolveStarterDemand(starterDemandFacts(worktree, starter, isBlankProject, requested));
        if (answer.act === 'announce') {
          broadcastFor(worktree);
          return;
        }
        if (answer.act === 'verify') {
          void report(worktree, worktree, answer.port, deps.workspaceTelemetryPropertiesFor?.(worktree))
            .catch((err: unknown) => { logger.error('starter re-report failed', { error: err }); })
            // The book is the only answer this press has; a rejected report must not leave it unsaid.
            .finally(() => { broadcastFor(worktree); });
          return;
        }
        if (answer.act === 'spawn') {
          // Off the chain: the adapter's ready wait would hold every report behind it.
          void startStarter(worktree, answer.port).catch((err: unknown) => {
            logger.error('starter re-spawn failed', { error: err });
          });
          return;
        }
        // In place the outside agent runs the folder's server and the Onlook Agent has no setup tools, so nothing would answer a Start (ONL-3462).
        if (isShownInPlace(worktree)) return;
        pendingFor(worktree).pressedStart();
        broadcastFor(worktree);
        const named = new Set(intent.entryIds ?? []);
        const folders = serverBookEntries(worktree)
          .filter((entry) => named.has(entry.id))
          .map((entry) => basename(entry.folder));
        noteStartIntent(worktree, folders);
        return;
      }
      const pressedSeats = seatsFor(worktree);
      const entriesToStop = selectedEntries;
      for (const entry of entriesToStop) {
        if (entry.ownership === 'users-own' || entry.ownership === 'unknown' || entry.ownership === 'studio-started') continue;
        for (const port of entry.ports) {
          if (runtimePorts.has(port.port)) continue;
          void (async () => {
            const identity = await identify(port.port, { workspacePath: worktree });
            if (identity === undefined || verifiesFor(identity, entry.folder, worktree) !== 'ours' || identity.pid <= 1 || (wslProject(worktree) === undefined && identity.pid === process.pid)) return;
            const send = (signal: NodeJS.Signals): void | Promise<void> => wslProject(worktree) === undefined ? signalProcess(identity.pid, signal) : signalWslListener(worktree, identity.pid, signal, identity.creationTime, identity.cwd);
            try { await send('SIGTERM'); } catch { return; }
            const escalationKey = `${worktree}\0${identity.pid}`;
            awaitingEscalation.set(escalationKey, () => send('SIGKILL'));
            try {
              await delay(2000);
              const still = await identify(port.port, { workspacePath: worktree });
              if (still?.pid === identity.pid && verifiesFor(still, entry.folder, worktree) === 'ours' && (wslProject(worktree) === undefined || identity.creationTime === still.creationTime)) {
                try { await send('SIGKILL'); } catch { return; }
              }
            } finally { awaitingEscalation.delete(escalationKey); }
          })().catch(() => { logger.error('scoped server stop failed'); });
        }
      }
      const studioOwned = (entryId: string): boolean =>
        serverBookEntries(worktree).some(
          (entry) => entry.id === entryId && entry.ownership === 'studio-started',
        );
      const stopSeat = (entryId: string, seat: Seat): void => {
        if (studioOwned(entryId)) {
          void starter?.stop(worktree).catch((err: unknown) => {
            logger.error('starter stop failed', { error: err });
          });
        }
        seat.monitor.pressedStop();
      };
      for (const entry of entriesToStop) {
        const seat = pressedSeats?.get(entry.id);
        if (seat !== undefined) stopSeat(entry.id, seat);
      }
      pendingFor(worktree).pressedStop();
      broadcastFor(worktree);
    },

    awaitRunning(worktreePath, port, boundMs, folder) {
      const wait = runningWait(worktreePath, port, folder);
      logger.info('readiness wait opened', { port, phase: wait.phase, bound_ms: boundMs });
      if (wait.phase === 'confirmed') return Promise.resolve(settledRunningWait(port, 'running'));
      // Answered now, not at the bound: only the folder that reported may answer, and nothing is watching its claim (ONL-3720).
      if (wait.phase === 'unwatched') return Promise.resolve(settledRunningWait(port, 'timed-out'));
      const { seat } = wait;
      return new Promise<AwaitRunningOutcome>((resolve) => {
        let settled = false;
        const observer = (event: SeatEvent): void => {
          if (event.kind === 'released') settle('timed-out');
          else if (event.state.status === 'running' && event.state.port === port) settle('running');
        };
        const settle = (outcome: AwaitRunningOutcome): void => {
          if (settled) return;
          settled = true;
          seat.observers.delete(observer);
          resolve(settledRunningWait(port, outcome));
        };
        seat.observers.add(observer);
        void delay(boundMs).then(() => { settle('timed-out'); });
      });
    },

    retainStarter(worktreePath) {
      const path = normalizePath(worktreePath);
      retainedStarters.add(path);
      return () => { retainedStarters.delete(path); };
    },

    stopStarterExcept(open) {
      const starter = deps.starter;
      if (starter === undefined) return;
      const normalizedOpen = new Set(Array.from(open, (worktree) => normalizePath(worktree)));
      for (const worktree of starter.running()) {
        if (normalizedOpen.has(normalizePath(worktree))) continue;
        if (retainedStarters.has(normalizePath(worktree))) continue;
        const stoppedPort = starter.portFor(worktree);
        const invalidate = stoppedPort === undefined ? undefined : portMeasurementInvalidator(worktree, stoppedPort);
        void starter.stop(worktree).then(() => {
          if (invalidate?.()) broadcastOpenBooks();
        }).catch((err: unknown) => {
          logger.error('starter stop on switch failed', { error: err });
        });
      }
    },

    turnStarted(worktreePath) {
      pendingIfAny(worktreePath)?.turnStarted();
    },

    turnEnded(worktreePath) {
      pendingIfAny(worktreePath)?.turnEnded();
    },

    snapshotFor,

    dispose() {
      // Synchronous, because quit does not wait: an unescalated SIGTERM leaves the port held after Studio is gone.
      for (const stop of awaitingEscalation.values()) {
        try { void Promise.resolve(stop()).catch(() => undefined); } catch { /* already gone */ }
      }
      awaitingEscalation.clear();
      for (const [worktreePath, seats] of workspaces) {
        invalidatePortMeasurements(worktreePath);
        teardownSlot(seats);
      }
      workspaces.clear();
      exitSubscription?.();
      setupExitSubscription?.();
      registrations.clear();
      pendings.clear();
      starterSpawns.clear();
      activeWorktree = undefined;
    },
  };
}

export function studioStarterEntry(worktreePath: string): ServerBookEntry | undefined {
  const entry = entryForFolder(worktreePath, worktreePath);
  return entry?.ownership === 'studio-started' ? entry : undefined;
}

function previousStarterPort(worktreePath: string): number | undefined {
  return studioStarterEntry(worktreePath)?.ports.at(-1)?.port;
}

/** `named` is the entries a Start press asked for; a demand that names none asks for whatever serves the project (ONL-3283). */
export function starterDemandFacts(
  worktreePath: string,
  starter: Pick<StarterControl, 'portFor' | 'isPresent'> | undefined,
  served: (worktreePath: string) => boolean,
  named?: readonly string[],
): StarterDemandFacts {
  const runningPort = starter?.portFor(worktreePath);
  const entry = studioStarterEntry(worktreePath);
  return {
    served: starter !== undefined && served(worktreePath),
    namesStarter: named === undefined || (entry !== undefined && named.includes(entry.id)),
    entryPort: entry?.ports.at(-1)?.port,
    runningPort,
    portMeasuredLive: entry?.ports.some((claim) => claim.port === runningPort && claim.measured === 'live') === true,
    templatePresent: () => starter?.isPresent(worktreePath) ?? false,
  };
}

export function isRegisteredBlankProject(worktreePath: string): boolean {
  const record = knownProject(worktreePath);
  return record !== undefined && record.internal !== 'artifacts' && workspaceOrigin(record) === 'blank';
}

function isShownInPlace(worktreePath: string): boolean {
  const record = knownProject(worktreePath);
  return record !== undefined && isInPlaceWorkspace(record);
}

/** Studio's starter serves it: a blank Project, or a folder shown in place with no app of its own. */
export function isStarterServedProject(worktreePath: string): boolean {
  return isRegisteredBlankProject(worktreePath) || servesPlainFolder(worktreePath);
}

let host: ServerHost | undefined;

export function createServerIntentHandler(deps: {
  workspaceOf(senderId: number): string | undefined;
  registered(cwd: string): boolean;
  press(intent: RunIntent, cwd: string): void;
}) {
  return (senderId: number, intent: RunIntent): void => {
    const worktree = deps.workspaceOf(senderId);
    if (!worktree || !deps.registered(worktree)) return;
    const press = (intent as { press?: unknown } | null | undefined)?.press;
    if (press !== 'start' && press !== 'stop') return;
    const entryId = (intent as { entryId?: unknown }).entryId;
    const rawIds = (intent as { entryIds?: unknown }).entryIds;
    const entryIds = Array.isArray(rawIds)
      ? rawIds.filter((id): id is string => typeof id === 'string')
      : undefined;
    deps.press({
      press,
      ...(typeof entryId === 'string' ? { entryId } : {}),
      ...(entryIds === undefined ? {} : { entryIds }),
    }, worktree);
  };
}

/** Registered before the agent host: a report seam captured as `undefined` drops the run's first report. */
export function registerServerBook(options: { starter?: StarterControl; recoveryChanged?: (worktreePath: string) => void } = {}): ServerHost {
  host = createServerHost({
    selectedProject: () => {
      const contents = activeContents();
      return contents === undefined ? undefined : workspaceOf(contents.id);
    },
    setup: {
      read: (cwd) => projectSetupService().read(cwd),
      onExit: (listener) => projectSetupService().onExit(listener),
      watchesPort: (cwd, port) => projectSetupService().watchesPort(cwd, port),
      run: (cwd, action) => projectSetupService().run(cwd, action),
      ownsPort: (cwd, port) => projectSetupService().ownsPort(cwd, port),
      serverIdsForPorts: (cwd, ports) => projectSetupService().serverIdsForPorts(cwd, ports),
      resolvePreview: (cwd, port, folder) => projectSetupService().resolvePreview(cwd, port, folder),
      refreshPreviews: (cwd) => projectSetupService().refreshPreviews(cwd),
    },
    frameAddresses: canvasFrameAddresses,
    emit: (worktreePath, state) => {
      views.routeTo(worktreePath, IPC_EMIT.serverState, state);
      options.recoveryChanged?.(worktreePath);
    },
    ...(options.starter === undefined ? {} : { starter: options.starter }),
    createPortFollow: (worktreePath, folder) => createServerPortFollow(applyCanvasOps, worktreePath, (port) => projectSetupService().resolvePreview(worktreePath, port, folder)),
    authorPortMove: createReverifyMoveAuthor(applyCanvasOps),
    attributionRoots: (worktreePath) => ({
      workspaceRoot: workspaceRoot(),
      sourceRepoRoot: knownProject(worktreePath)?.sourceRepoRoot,
    }),
    onFrameState: (change) => {
      const previous = previewDiagnostics(change.worktreePath);
      const endpoint = change.port === undefined ? newPreviewAttempt() : previewDiagnostics(change.worktreePath, change.port);
      recordProjectPreviewDiagnostics(change.worktreePath, {
        ...endpoint,
        was_live: previous.was_live || change.state === 'live',
        ...(change.port === undefined ? {} : { expected_port: endpoint.expected_port ?? change.port }),
        ...(change.state === 'live' ? { was_live: true, actual_port: change.port ?? null, cause: 'unknown' as const } : {}),
        ...(change.state === 'unreachable' ? { cause: change.port !== undefined && serverWasStopped(change.worktreePath, [{ folder: change.folder, port: change.port }]) ? 'user_stop' as const : endpoint.cause !== 'unknown' ? endpoint.cause : change.wasLive ? 'server_down' as const : 'not_started' as const } : {}),
      });
      capture('frame_state_changed', {
        ...change.workspaceTelemetry,
        state: change.state,
        elapsed_ms: change.elapsedMs,
      }, change.worktreePath);
      recordPreviewSettlement({
        workspaceTelemetry: change.workspaceTelemetry,
        workspacePath: change.worktreePath,
        state: change.state,
        elapsedMs: change.elapsedMs,
        entryPoint: settleCreationPreview(change.workspaceTelemetry.project_id, change.state, change.worktreePath),
      });
    },
    workspaceTelemetryPropertiesFor: resolveWorkspaceTelemetryProperties,
  });
  installFrameHealthProofHook(() => host);

  const handleIntent = createServerIntentHandler({
    workspaceOf,
    registered: (cwd) => registeredProject(cwd) !== undefined,
    press: (intent, cwd) => host?.press(intent, cwd),
  });
  // The handler looks the sender up again: it also drops a Project the registry no longer holds.
  on(IPC_SEND.serverIntent, (_project, intent, event) => handleIntent(event.sender.id, intent));

  return host;
}

export function serverHost(): ServerHost | undefined {
  return host;
}

export function openServerBookForProject(worktreePath: string): Promise<void> {
  return host?.openProject(worktreePath) ?? Promise.resolve();
}

export function closeServerBookProject(onlyIf?: string): void {
  void host?.closeProject(onlyIf);
}

export function deactivateServerBook(): void {
  void host?.deactivateProject();
}

export function stopStarterExcept(open: ReadonlySet<string>): void {
  host?.stopStarterExcept(open);
}

export function disposeServerBook(): void {
  host?.dispose();
  removeFrameHealthProofHook();
}
