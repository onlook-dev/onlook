import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { app, utilityProcess } from 'electron';
import { userEnv } from '../env/shell-env.js';
import type { StarterControl } from '../server/index.js';
import { stateRoot } from '../state/root.js';
import { isStudioServerFile, starterModulePath } from './adapter.js';
import { writeStaticServer } from './adapters/static.js';
import { createStarterRunner, STARTER_SERVICE_PREFIX, type StarterRunner } from './runner.js';
import { STARTER_SERVER_FILE } from './scaffold.js';
import { t } from '@studio/i18n';
import { log } from '../log/index.js';
import { capture, resolveWorkspaceTelemetryProperties } from '../telemetry/index.js';
import { recordProjectPreviewDiagnostics } from '../workspace/preview-diagnostics.js';
import { wslProject } from '../env/wsl.js';
import { forkWslStarter, occupiedWslStarterPorts } from './wsl.js';
import { ensureWslEnvironment } from '../env/wsl-env.js';
import { servesPlainFolder } from '../workspace/store.js';
import { wakeFramesServedOn } from '../frames/activity.js';

const logger = log('starter');

export type StarterHost = StarterRunner;

function isStudioServerPresent(worktree: string): boolean {
  let content: string;
  try {
    content = readFileSync(join(worktree, STARTER_SERVER_FILE), 'utf8');
  } catch {
    return false;
  }
  if (isStudioServerFile(content)) return true;
  logger.warn(`${STARTER_SERVER_FILE} in the worktree is not Studio's template; not re-spawning it`);
  return false;
}

let host: StarterHost | undefined;

// After `app` is ready. `utilityProcess.fork`, not `ELECTRON_RUN_AS_NODE`: no dependence on the `runAsNode` fuse.
export function registerStarter(): StarterHost {
  const runner = createStarterRunner({
    fork: (modulePath, options) => wslProject(options.cwd) !== undefined
      ? forkWslStarter(modulePath, options)
      : utilityProcess.fork(modulePath, [], {
        cwd: options.cwd,
        env: options.env,
        stdio: 'pipe',
        serviceName: options.serviceName,
      }),
    env: async (cwd) => { await ensureWslEnvironment(cwd); return { ...(await userEnv()), STARTER_WAITING_TEXT: t('frame.waitingForIndex') }; },
    occupiedRuntimePorts: (cwd, preferred, signal) => {
      if (wslProject(cwd) === undefined) return undefined;
      return ensureWslEnvironment(cwd).then(() => {
        signal.throwIfAborted();
        return occupiedWslStarterPorts(cwd, preferred, signal);
      });
    },
    diagnostics: recordProjectPreviewDiagnostics,
    serverExited: (cwd) => capture('dev_server_exited', { ...resolveWorkspaceTelemetryProperties(cwd) }, cwd),
    servedFromOutside: servesPlainFolder,
    modulePath: (worktree) => {
      const staticServer = (): string => writeStaticServer(wslProject(worktree) === undefined ? join(stateRoot(), 'starter') : join(dirname(worktree), '.onlook-runtime'));
      return servesPlainFolder(worktree) ? staticServer() : starterModulePath(worktree, staticServer);
    },
  });
  runner.onReload((_cwd, port) => { void wakeFramesServedOn(port); });
  app.on('child-process-gone', (_event, details) => {
    if (!details.name?.startsWith(STARTER_SERVICE_PREFIX)) return;
    logger.warn('starter child gone', { reason: details.reason, exit_code: details.exitCode });
  });
  host = {
    ...runner,
    isPresent: (worktree) => servesPlainFolder(worktree) || isStudioServerPresent(worktree),
  } satisfies StarterControl;
  return host;
}

export function starterHost(): StarterHost | undefined {
  return host;
}

export function disposeStarter(): void {
  host?.dispose();
}
