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
  parsePs,
  parseWindowsResources,
  ramBucket,
  summarizeResources,
  thermalState,
  type Classified,
  type ElectronProcess,
  type PsRow,
  type ViewProcess,
} from './resources.js';
import { hostPlatform, isMac, isWindows, systemExecutable } from '../env/platform.js';
import { createResourceReports } from './reports.js';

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

export function readPs(execute = execFile, platform: NodeJS.Platform = hostPlatform(), timeout = PS_LIMIT_MS): Promise<PsRow[]> {
  const windows = isWindows(platform);
  const file = windows ? systemExecutable('WindowsPowerShell/v1.0/powershell.exe') : '/bin/ps';
  const columns = 'ProcessId,ParentProcessId,WorkingSetSize,KernelModeTime,UserModeTime,Name';
  const args = windows
    ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process -Property ${columns} | Select-Object ${columns} | ConvertTo-Json -Compress`]
    : ['-Ao', 'pid=,ppid=,rss=,time=,comm='];
  return new Promise((resolve, reject) => {
    const child = execute(file, args, { timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error !== null) reject(Object.assign(error, { stderr }));
      else {
        try {
          resolve((windows ? parseWindowsResources(stdout, process.pid) : parsePs(stdout)).filter((row) => row.pid !== child.pid));
        } catch (cause) {
          reject(cause);
        }
      }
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

export async function readResourceProcesses(readers = { readPs, viewProcesses, electronProcesses }): Promise<{ processes: Classified[]; views: ViewProcess[]; syncMs: number }> {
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
    return { processes, views, syncMs: performance.now() - began };
  } catch (cause) {
    throw new ResourceSampleError(stage, cause);
  }
}

interface CpuBaseline {
  cpu: ReadonlyMap<number, number>;
  openedAt: number;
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
  const timers: ReturnType<typeof setTimeout>[] = [];
  const isCurrent = (): boolean => (samplingState.phase === 'reading' || samplingState.phase === 'waiting') && samplingState.owner === owner;
  const stop = (): void => {
    if (!isCurrent()) return;
    samplingState = { phase: 'stopped' };
    for (const timer of timers) clearTimeout(timer);
    reports.stop();
  };

  const sample = async (boot = false): Promise<void> => {
    if (samplingState.phase !== 'waiting' || samplingState.owner !== owner) return;
    if (!currentTelemetryConfig().enabled) { stop(); return; }
    const baseline = samplingState.baseline;
    samplingState = { phase: 'reading', owner, baseline, stop };
    try {
      const { processes, views, syncMs } = await readResourceProcesses(readers ?? {
        readPs: () => readPs(execFile, hostPlatform(), boot ? BOOT_PS_LIMIT_MS : PS_LIMIT_MS), viewProcesses, electronProcesses,
      });
      if (!isCurrent()) return;
      if (!currentTelemetryConfig().enabled) { stop(); return; }
      const began = performance.now();
      const nextBaseline = { cpu: new Map(processes.map((process) => [process.pid, process.cpuSeconds])), openedAt: began };
      if (baseline === undefined) {
        samplingState = { phase: 'waiting', owner, baseline: nextBaseline, stop };
        return;
      }
      const host = tabHost();
      const summary = summarizeResources(processes, views, baseline.cpu, {
        windowMs: began - baseline.openedAt,
        openTabs: host?.openTabCount ?? 0,
        webviews: views.filter((view) => view.kind === 'frame').length,
        uptimeMin: process.uptime() / 60,
        onBattery: onBattery(),
        thermalState: thermalState(thermal()),
        displayHz: displayHz(),
        ramBucket: ramBucket(totalmem()),
        instrumentMs: 0,
      });
      summary.instrument_ms = Math.round(syncMs + (performance.now() - began));
      reports.sample(summary, began);
      samplingState = { phase: 'waiting', owner, baseline: nextBaseline, stop };
    } catch (error) {
      if (!isCurrent()) return;
      samplingState = { phase: 'waiting', owner, baseline, stop };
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
