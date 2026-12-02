import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import electron, { app } from 'electron';
import { handle, on } from '../ipc/bridge.js';
import { IPC_EMIT, IPC_INVOKE, IPC_SEND, type UpdateState } from '@studio/events';
import type { AppUpdater } from 'electron-updater';
import { broadcastToRenderers } from '../tabs/broadcast.js';
import { reportUpdateFailure } from './check.js';
import { createUpdateSession } from './session.js';
import { installUpdateProof } from './proof.js';
import { UpdateMachine } from './machine.js';
import { log } from '../log/index.js';
import { capabilities } from '../cloud/capabilities.js';
import { isMac, isWindows } from '../env/platform.js';
import { devSwitches } from '../env/dev-switches.js';
import { capture } from '../telemetry/index.js';
import { createUpdateRecovery } from './recovery.js';
import { createWindowsSignatureVerifier } from './signature.js';

const logger = log('updater');

/** Matches the placeholder `publish.url` in electron-builder.yml; `.invalid` never resolves (RFC 2606). */
const PLACEHOLDER_HOST = '.invalid';

/** electron-updater's messages carry a stack with absolute in-bundle paths; only the first line crosses IPC. */
const firstLine = (message: string): string => message.split('\n')[0] ?? message;

const listeners = new Set<(next: UpdateState) => void>();

const machine = new UpdateMachine({
  waitForNativeStage: isMac(),
  onInstallFailure: (error) => {
    logger.warn('install failed', { error });
    reportUpdateFailure('install', error);
  },
  emit: (next) => {
    broadcastToRenderers(IPC_EMIT.updateState, next);
    for (const listener of listeners) listener(next);
  },
});

type UpdaterLifecycle =
  | { phase: 'uninitialized' }
  | { phase: 'initializing'; wiring: Promise<void>; owner: AbortController }
  | { phase: 'ready'; session: ReturnType<typeof createUpdateSession> }
  | { phase: 'unavailable' }
  | { phase: 'disposed' };
let lifecycle: UpdaterLifecycle = { phase: 'uninitialized' };
const activeSession = (): ReturnType<typeof createUpdateSession> | undefined => lifecycle.phase === 'ready' ? lifecycle.session : undefined;

export function updateState(): UpdateState {
  return machine.current();
}

export function onUpdateStateChange(listener: (next: UpdateState) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function loudlyOff(reason: string, detail: string[]): void {
  logger.info('auto-update is off; this build will not update itself', { reason, detail: detail.join(' ') });
  machine.unsupported(reason);
}

interface FeedConfig {
  provider?: string;
  url?: string;
}

function readFeedConfig(): FeedConfig | undefined {
  const path = join(process.resourcesPath, 'app-update.yml');
  try {
    const raw = readFileSync(path, 'utf8');
    return {
      provider: raw.match(/^provider:\s*(.+)$/m)?.[1]?.trim(),
      url: raw.match(/^url:\s*(.+)$/m)?.[1]?.trim(),
    };
  } catch {
    return undefined;
  }
}

/** Called before `createWindow()`: the renderer asks `update:status` at mount. */
export function registerUpdaterHandlers(): void {
  handle(IPC_INVOKE.updateStatus, (): UpdateState => machine.current());
  on(IPC_SEND.updateRestart, () => restartToUpdate());
  on(IPC_SEND.updateCheck, () => void checkForUpdatesNow());
  on(IPC_SEND.updateOnline, () => void activeSession()?.online());
}

export function initAutoUpdater(): void {
  if (lifecycle.phase !== 'uninitialized') return;
  lifecycle = { phase: 'unavailable' };
  if (!capabilities().updates) {
    machine.unsupported('Source builds do not update themselves.');
    return;
  }
  const proof = installUpdateProof(machine);
  if (proof) {
    lifecycle = { phase: 'ready', session: proof };
    return;
  }
  if (devSwitches.autoUpdate === '0') {
    logger.info('disabled by STUDIO_AUTO_UPDATE=0');
    machine.unsupported('Auto-update is disabled by STUDIO_AUTO_UPDATE=0.');
    return;
  }

  if (!app.isPackaged) {
    logger.info('skipped: not a packaged build');
    machine.unsupported('This is a development build and does not update itself.');
    return;
  }

  const feed = readFeedConfig();

  if (!feed?.url) {
    loudlyOff('No app-update.yml in the app bundle.', [
      'electron-builder writes it from `publish:` in electron-builder.yml.',
      'If that block was removed, updates cannot be delivered at all.',
    ]);
    return;
  }

  if (feed.provider !== 'generic') {
    loudlyOff(`Refusing to run against the "${feed.provider}" provider.`, [
      'Only the generic provider is allowed. The github provider embeds a',
      'token in the shipped app when the repo is private — every recipient',
      'of the DMG would have it. Fix publish: in electron-builder.yml.',
    ]);
    return;
  }

  if (feed.url.includes(PLACEHOLDER_HOST)) {
    loudlyOff('The update feed URL is still the placeholder.', [
      `  ${feed.url}`,
      '',
      'To turn updates on: stand up a static host, point publish.url in',
      'apps/studio/electron-builder.yml at it, and upload the .zip plus',
      'latest-mac.yml from each cut.',
    ]);
    return;
  }

  const owner = new AbortController();
  app.on('will-quit', () => {
    owner.abort();
    lifecycle = { phase: 'disposed' };
  });
  const wiring = wire(feed.url, owner.signal).then((session) => {
    if (owner.signal.aborted) return;
    lifecycle = session === undefined ? { phase: 'unavailable' } : { phase: 'ready', session };
  });
  lifecycle = { phase: 'initializing', wiring, owner };
}

/** `import { autoUpdater }` typechecks but resolves to undefined (a CJS getter the module lexer cannot see); only the default export carries it. */
async function loadAutoUpdater(): Promise<AppUpdater> {
  const mod = await import('electron-updater');
  const viaDefault = (mod as unknown as { default?: { autoUpdater?: AppUpdater } }).default
    ?.autoUpdater;
  const resolved = viaDefault ?? mod.autoUpdater;
  if (resolved == null) {
    throw new Error(
      'electron-updater exposed no autoUpdater on either the default or named export',
    );
  }
  if (isWindows() && 'verifyUpdateCodeSignature' in resolved) {
    resolved.verifyUpdateCodeSignature = createWindowsSignatureVerifier();
  }
  return resolved;
}

async function wire(url: string, signal: AbortSignal): Promise<ReturnType<typeof createUpdateSession> | undefined> {
  let autoUpdater: AppUpdater;
  let session: ReturnType<typeof createUpdateSession>;

  // Covers bringing the machinery up only; a check inside it turns an offline launch into `unsupported` (ONL-1844).
  try {
    autoUpdater = await loadAutoUpdater();
    if (signal.aborted) return;

    session = createUpdateSession(autoUpdater, machine, isMac() ? electron.autoUpdater : undefined, reportUpdateFailure, undefined, createUpdateRecovery(app.getVersion()), () => electron.net.isOnline());
    logger.info('enabled', { url });
  } catch (error) {
    if (signal.aborted) return;
    const message = error instanceof Error ? error.message : String(error);
    logger.warn('could not initialise', { error });
    reportUpdateFailure('check', error);
    machine.unsupported(firstLine(message));
    return;
  }

  // `checkForUpdatesAndNotify` adds an OS notification that fires about hourly at our push cadence (ONL-2013).
  machine.startPeriodicChecks(() => void session.check());
  const resume = (): void => { void session.check(); };
  electron.powerMonitor.on('resume', resume);
  app.on('will-quit', () => {
    electron.powerMonitor.removeListener('resume', resume);
    session.dispose();
  });

  void session.check();
  return session;
}

export async function checkForUpdatesNow(): Promise<void> {
  if (lifecycle.phase === 'initializing') await lifecycle.wiring;

  const state = machine.current();
  const session = activeSession();
  if (!session) {
    capture('update_check_unavailable', { reason: state.status === 'unsupported' ? 'unsupported' : 'not_initialized' });
    logger.info('check refused', { reason: state.message ?? 'no updater' });
    machine.refusedCheck();
    return;
  }
  await session.check(true);
}

export function restartToUpdate(): void {
  const instance = activeSession();
  if (instance === undefined) {
    logger.info('restart refused: no updater');
    return;
  }
  instance.restart();
}
