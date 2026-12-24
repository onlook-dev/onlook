import { execFile } from 'node:child_process';
import { totalmem } from 'node:os';
import { performance } from 'node:perf_hooks';
import electron from 'electron';
import { log } from '../log/index.js';
import { isTaskManagerSender } from '../ipc/roles.js';
import { STARTER_SERVICE_PREFIX } from '../starter/runner.js';
import { tabHost } from '../tabs/host.js';
import { capture, currentTelemetryConfig, perfWindowOverride } from '../telemetry/index.js';
import {
  classifyDescendants,
  classifyElectron,
  crashResources,
  parsePs,
  ramBucket,
  summarizeResources,
  thermalState,
  type Classified,
  type ElectronProcess,
  type ProcessListState,
  type PsRow,
  type RecordedReading,
  type ViewProcess,
} from './resources.js';
import { hostPlatform, isMac, isWindows } from '../env/platform.js';
import { agentActivity } from '../agent-host/agent-busy.js';
import { windowPresence, type PresencePhase } from '../window/presence.js';
import { createResourceReports } from './reports.js';
import { createLoopWatch } from './loop.js';

const WINDOW_MS = 5 * 60_000;
const FIRST_SAMPLE_MS = 60_000;
const PS_LIMIT_MS = 5_000;
const BOOT_PS_LIMIT_MS = 15_000;

const logger = log('perf');

function viewProcesses(): ViewProcess[] {
  const host = tabHost();
  const views: ViewProcess[] = [];
  for (const contents of electron.webContents.getAllWebContents()) {
    if (contents.isDestroyed() || isTaskManagerSender(contents)) continue;
    const pid = contents.getOSProcessId();
    if (contents.getType() === 'webview') {
      const hostPid = contents.hostWebContents?.getOSProcessId();
      views.push({ pid, kind: 'frame', ...(hostPid === undefined ? {} : { hostPid }) });
    } else {
      views.push({ pid, kind: host?.isBandContents(contents.id) === true ? 'band' : 'tab' });
    }
  }
  return views;
}

export function electronProcesses(): ElectronProcess[] {
  return electron.app.getAppMetrics().map((metric) => ({
    pid: metric.pid,
    type: metric.type,
    ...(metric.serviceName === undefined ? {} : { serviceName: metric.serviceName }),
    ...(metric.name === undefined ? {} : { name: metric.name }),
    residentKb: metric.memory.workingSetSize,
    cpuSeconds: metric.cpu.cumulativeCPUUsage ?? 0,
  }));
}

/** Every process list Windows offers runs a program per reading, so measuring there starts none (ONL-2582). */
function processListState(platform: NodeJS.Platform = hostPlatform()): ProcessListState {
  return isWindows(platform) ? 'unavailable' : 'read';
}

/** Columns only: no command line is asked for, so none can leak. */
export function readPs(execute = execFile, platform: NodeJS.Platform = hostPlatform(), timeout = PS_LIMIT_MS): Promise<PsRow[]> {
  if (processListState(platform) === 'unavailable') return Promise.resolve([]);
  return new Promise((resolve, reject) => {
    const child = execute('/bin/ps', ['-Ao', 'pid=,ppid=,rss=,time=,comm='], { timeout, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error !== null) reject(Object.assign(error, { stderr }));
      else resolve(parsePs(stdout).filter((row) => row.pid !== child.pid));
    });
  });
}

function displayHz(): number {
  const window = tabHost()?.window;
  const display = window === undefined ? electron.screen.getPrimaryDisplay() : electron.screen.getDisplayMatching(window.getBounds());
  return display.displayFrequency;
}

function onBattery(): boolean {
  try {
    return electron.powerMonitor.isOnBatteryPower();
  } catch {
    return false;
  }
}

function thermal(): string | undefined {
  try {
    return isMac() ? electron.powerMonitor.getCurrentThermalState() : undefined;
  } catch {
    return undefined;
  }
}

export async function readResourceProcesses(readers = { readPs, viewProcesses, electronProcesses }): Promise<{ processes: Classified[]; metrics: ElectronProcess[]; views: ViewProcess[]; syncMs: number; processList: ProcessListState }> {
  let stage = 'process-list';
  try {
    const rows = await readers.readPs();
    const began = performance.now();
    stage = 'views';
    const views = readers.viewProcesses();
    stage = 'electron-metrics';
    const metrics = readers.electronProcesses();
    stage = 'classify';
    const electronPids = new Set(metrics.map((metric) => metric.pid));
    const starterPids = new Set(
      metrics
        .filter((metric) => [metric.serviceName, metric.name].some((label) => label?.startsWith(STARTER_SERVICE_PREFIX) === true))
        .map((metric) => metric.pid),
    );
    const processes = [...classifyElectron(metrics, views), ...classifyDescendants(rows, process.pid, electronPids, starterPids, views)];
    return { processes, metrics, views, syncMs: performance.now() - began, processList: processListState() };
  } catch (cause) {
    throw new ResourceSampleError(stage, cause);
  }
}

interface CpuBaseline {
  cpu: ReadonlyMap<number, number>;
  openedAt: number;
  presence: Record<PresencePhase, number>;
  agentBusyMs: number;
}

type SamplingState =
  | { phase: 'idle' }
  | { phase: 'reading' | 'waiting'; owner: symbol; baseline: CpuBaseline | undefined; stop(): void }
  | { phase: 'stopped' };

let samplingState: SamplingState = { phase: 'idle' };

class ResourceSampleError extends Error {
  constructor(readonly stage: string, cause: unknown) {
    super('resource sample failed', { cause });
  }
}

export function reportResourceSampleFailure(error: unknown): void {
  const cause = error instanceof ResourceSampleError ? error.cause : error;
  const fields = cause !== null && typeof cause === 'object' ? cause as Record<string, unknown> : {};
  logger.warn('resource sample failed', {
    stage: error instanceof ResourceSampleError ? error.stage : 'summary',
    error_class: cause instanceof Error ? cause.name : 'unknown',
    reason: cause instanceof Error ? cause.message : 'non-error rejection',
    ...(typeof fields['code'] === 'string' || typeof fields['code'] === 'number' ? { code: fields['code'] } : {}),
    ...(typeof fields['signal'] === 'string' || fields['signal'] === null ? { signal: fields['signal'] } : {}),
    ...(typeof fields['killed'] === 'boolean' ? { killed: fields['killed'] } : {}),
    ...(typeof fields['stderr'] === 'string' ? { stderr: fields['stderr'] } : {}),
  });
}

let readingRecorder: ((reading: RecordedReading) => void) | undefined;

/** Registered from `main/index.ts`: `main/errors` sits above this module, and a killed process takes no reading of its own (ONL-3795). */
export function setResourceReadingRecorder(record: typeof readingRecorder): void {
  readingRecorder = record;
}

export function stopResourceSampling(): void {
  if (samplingState.phase === 'reading' || samplingState.phase === 'waiting') samplingState.stop();
}

export function refreshResourceSampling(readers?: Parameters<typeof readResourceProcesses>[0]): void {
  if (currentTelemetryConfig().enabled) startResourceSampling(readers);
  else stopResourceSampling();
}

/** Telemetry on only: off, nothing is sampled. */
export function startResourceSampling(readers?: Parameters<typeof readResourceProcesses>[0]): () => void {
  if (samplingState.phase === 'reading' || samplingState.phase === 'waiting') return samplingState.stop;
  if (!currentTelemetryConfig().enabled) return () => undefined;
  const owner = Symbol('resource-sampling');
  const windowMs = perfWindowOverride() ?? WINDOW_MS;
  const reports = createResourceReports((summary) => capture('app_resources_sampled', summary));
  const loop = createLoopWatch();
  const timers: ReturnType<typeof setTimeout>[] = [];
  const isCurrent = (): boolean => (samplingState.phase === 'reading' || samplingState.phase === 'waiting') && samplingState.owner === owner;
  const stop = (): void => {
    if (!isCurrent()) return;
    samplingState = { phase: 'stopped' };
    for (const timer of timers) clearTimeout(timer);
    reports.stop();
    loop.stop();
  };

  const sample = async (boot = false): Promise<void> => {
    if (samplingState.phase !== 'waiting' || samplingState.owner !== owner) return;
    if (!currentTelemetryConfig().enabled) { stop(); return; }
    const baseline = samplingState.baseline;
    samplingState = { phase: 'reading', owner, baseline, stop };
    let nextBaseline: CpuBaseline | undefined;
    try {
      const { processes, metrics, views, syncMs, processList } = await readResourceProcesses(readers ?? {
        readPs: () => readPs(execFile, hostPlatform(), boot ? BOOT_PS_LIMIT_MS : PS_LIMIT_MS), viewProcesses, electronProcesses,
      });
      if (!isCurrent()) return;
      if (!currentTelemetryConfig().enabled) { stop(); return; }
      const began = performance.now();
      const presence = windowPresence.totals(began);
      const agentBusyMs = agentActivity.totals(began).busy;
      nextBaseline = {
        cpu: new Map(processes.map((process) => [process.pid, process.cpuSeconds])),
        openedAt: began,
        presence,
        agentBusyMs,
      };
      // The one read, on the path both branches take, so the accumulation spans exactly `window_ms` (ONL-3796).
      const loopReading = loop.take();
      if (baseline === undefined) {
        samplingState = { phase: 'waiting', owner, baseline: nextBaseline, stop };
        return;
      }
      const host = tabHost();
      const uptimeSeconds = process.uptime();
      const summary = summarizeResources(processes, views, baseline.cpu, {
        windowMs: began - baseline.openedAt,
        openTabs: host?.openTabCount ?? 0,
        webviews: views.filter((view) => view.kind === 'frame').length,
        uptimeMin: uptimeSeconds / 60,
        onBattery: onBattery(),
        thermalState: thermalState(thermal()),
        displayHz: displayHz(),
        ramBucket: ramBucket(totalmem()),
        instrumentMs: 0,
        processList,
        loop: loopReading,
        hiddenMs: presence.hidden - baseline.presence.hidden,
        unfocusedMs: presence.unfocused - baseline.presence.unfocused,
        focusedMs: presence.focused - baseline.presence.focused,
        agentBusyMs: agentBusyMs - baseline.agentBusyMs,
      });
      summary.instrument_ms = Math.round(syncMs + (performance.now() - began));
      reports.sample(summary, began);
      // Through the same fold the crash path uses, so the recorded figure and the one a crash carries count the same processes (ONL-3795).
      const { app_mb: appMb } = crashResources(metrics, uptimeSeconds);
      try {
        readingRecorder?.({ uptimeSeconds, ...(appMb === undefined ? {} : { appMb }) });
      } catch (error) {
        logger.warn('recording the reading failed', { error_class: error instanceof Error ? error.name : 'unknown' });
      }
      samplingState = { phase: 'waiting', owner, baseline: nextBaseline, stop };
    } catch (error) {
      if (!isCurrent()) return;
      // A failure past the read has already emptied the watcher, so the baseline advances with it (ONL-3796).
      samplingState = { phase: 'waiting', owner, baseline: nextBaseline ?? baseline, stop };
      reportResourceSampleFailure(error);
    }
  };

  const run = (): void => {
    void sample();
  };

  samplingState = { phase: 'waiting', owner, baseline: undefined, stop };
  void sample(true);
  const first = setTimeout(() => {
    if (!isCurrent()) return;
    run();
    const interval = setInterval(run, windowMs);
    interval.unref();
    timers.push(interval);
  }, Math.min(FIRST_SAMPLE_MS, windowMs));
  first.unref();
  timers.push(first);
  return stop;
}
