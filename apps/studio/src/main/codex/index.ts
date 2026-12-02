import { shell } from 'electron';
import { handle } from '../ipc/bridge.js';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  IPC_EMIT,
  IPC_INVOKE,
  type CodexSetupState,
  type CodexSetupStatus,
  type SetupEntryPoint,
} from '@studio/events';

import { checkHealth, resolveCodex } from '../agent-host/appserver/resolve.js';
import { broadcastToRenderers } from '../tabs/broadcast.js';
import { checkSetupAbandoned, recordAgentSetupStep, recordCodexSetupState } from '../telemetry/setup-step.js';
import type { SetupFailureInput } from '../telemetry/setup-failure.js';
import { t, type StringKey } from '@studio/i18n';
import { acquireCodex, type AcquireFailure } from './acquire.js';
import { createClaudeBrowsers } from '../claude/browsers.js';
import { startChatGptLogin, type LoginHandle } from './login.js';
import { CodexSetupModel, type CodexFailureState, type CodexLogin, type CodexOperation, type CodexRun } from './model.js';
import { CODEX_VERSION, codexCacheRoot, codexInstallRoot } from './paths.js';
import { validateCodex, type ValidationFailure } from './validate.js';
import { log } from '../log/index.js';
import { hostPlatform } from '../env/platform.js';
import { devSwitches } from '../env/dev-switches.js';

const logger = log('codex');

const ACQUIRE_DETAIL: Record<AcquireFailure, StringKey> = {
  metadata: 'onboarding.setup.codex.detail.metadata',
  prepare: 'onboarding.setup.codex.detail.prepare',
  integrity: 'onboarding.setup.codex.detail.integrity',
  download: 'onboarding.setup.codex.detail.download',
};

const VALIDATION_DETAIL: Record<ValidationFailure, StringKey | undefined> = {
  unusable: 'onboarding.setup.codex.detail.unusable',
  'no-version': 'onboarding.setup.codex.detail.noVersion',
  exited: 'onboarding.setup.codex.detail.exited',
  connection: 'onboarding.setup.codex.detail.connection',
  timeout: 'onboarding.setup.codex.detail.timeout',
  home: 'onboarding.setup.codex.detail.home',
};

function detail(key: StringKey | undefined): string | undefined {
  return key === undefined ? undefined : t(key);
}

/** Harness pin of the reported state only; not gated on `is.dev` because `test:e2e:packaged` drives the signed `.app`. */
function pinnedSetup(): CodexSetupState | undefined {
  const pinned = devSwitches.codexSetup;
  if (!pinned) return undefined;
  const allowed: CodexSetupStatus[] = [
    'unsupported',
    'idle',
    'checking',
    'downloading',
    'validating',
    'ready',
    'failed',
    'broken',
    'outdated',
    'signed-out',
    'signing-in',
  ];
  const status = allowed.find((candidate) => candidate === pinned);
  if (!status) {
    throw new Error(
      `STUDIO_CODEX_SETUP="${pinned}" is not a CodexSetupStatus. ` +
        `Expected one of: ${allowed.join(', ')}.`,
    );
  }
  switch (status) {
    case 'downloading': return { status, percent: 42 };
    case 'unsupported':
    case 'outdated': return { status, message: '' };
    default: return { status };
  }
}

export interface CodexHostOptions {
  onState?: (state: CodexSetupState) => void;
  startLogin?: typeof startChatGptLogin;
  openExternal?: (url: string) => Promise<void>;
  openInBrowser?: (browserId: string, url: string) => Promise<void>;
  validate?: typeof validateCodex;
  acquire?: typeof acquireCodex;
}

/** What one acquisition needs from the world: the model holds its phase, this holds its wire. */
interface Acquisition {
  readonly run: CodexRun;
  readonly promise: Promise<void>;
  readonly controller: AbortController;
}

interface LoginOwner {
  readonly login: CodexLogin;
  readonly promise: Promise<void>;
  handle?: LoginHandle;
}

// The same browsers the Claude sign-in offers; ChatGPT's page opens in the one picked.
const browserAccess = createClaudeBrowsers();

class CodexHost {
  private readonly options: CodexHostOptions;
  private readonly model: CodexSetupModel;
  private readonly onState: CodexHostOptions['onState'];
  private acquisition: Acquisition | undefined;
  private login: LoginOwner | undefined;

  constructor(options: CodexHostOptions = {}) {
    this.options = options;
    this.onState = options.onState;
    this.model = new CodexSetupModel({
      emit: (state) => {
        broadcastToRenderers(IPC_EMIT.codexState, state);
        this.onState?.(state);
      },
    });
  }

  current(): CodexSetupState {
    return pinnedSetup() ?? this.model.current();
  }

  async preCheck(): Promise<void> {
    if (pinnedSetup() !== undefined) return;
    // Above the login: the session has no runtime to start until the installation it is waiting on finishes (ONL-2925).
    if (this.acquisition !== undefined) return this.acquisition.promise;
    // A login owns setup and may sit on the browser for minutes; waiting for it parks the session that asked (ONL-3107).
    if (this.login !== undefined) return;
    if (this.readyStillHolds()) return;

    const root = codexInstallRoot();
    const resolved = resolveCodex(root);
    if (resolved !== null && checkHealth(resolved, root).ok) {
      this.model.grantConsent();
      this.model.binaryFound(resolved.bin);
      await this.startAcquisition('silent', root);
      return;
    }
    if (hasPreviousInstall()) this.model.grantConsent();
    this.model.copyMissing();
    // A copy nobody asked for is never downloaded, and a restore that failed waits for Set up rather than retrying each session.
    if (!this.model.hasConsent() || this.model.awaitsSetup()) return;
    await this.startAcquisition('silent');
  }

  install(): { accepted: boolean } {
    if (pinnedSetup() !== undefined) return { accepted: true };
    if (this.login !== undefined) return { accepted: true };
    const inFlight = this.acquisition;
    if (inFlight !== undefined && this.model.isCurrent(inFlight.run)) {
      this.model.reveal(inFlight.run);
      return { accepted: true };
    }
    if (this.readyStillHolds()) return { accepted: true };
    recordAgentSetupStep('codex', 'install_started');
    void this.startAcquisition('explicit');
    return { accepted: true };
  }

  signIn(entryPoint?: SetupEntryPoint, browserId?: string): { accepted: boolean } {
    if (pinnedSetup() !== undefined) return { accepted: true };
    if (this.login !== undefined) return { accepted: true };
    const login = this.model.signInStarted();
    if (login === undefined) return { accepted: true };
    const completion = Promise.withResolvers<void>();
    const owner: LoginOwner = { login, promise: completion.promise };
    this.login = owner;
    recordAgentSetupStep('codex', 'sign_in_started', entryPoint === undefined ? {} : { entryPoint });
    void this.runSignIn(owner, browserId)
      .catch((error: unknown) => this.loginFallback(owner, messageOf(error)))
      .finally(() => {
        if (this.login === owner) this.login = undefined;
        this.model.signInReleased(owner.login);
        completion.resolve();
      });
    return { accepted: true };
  }

  /** A sheet close never cancels an operation it did not start: a download the designer asked for finishes in the background (ONL-3405). */
  async cancelSignIn(): Promise<void> {
    const owner = this.login;
    if (owner === undefined) {
      const inFlight = this.acquisition;
      // A download the designer asked for and left running is not an abandoned attempt: it still reports its own outcome.
      if (inFlight === undefined || !this.model.isExplicit(inFlight.run)) checkSetupAbandoned('codex');
      return;
    }
    const handle = owner.handle;
    if (!this.model.signInCancelled(owner.login)) return;
    recordAgentSetupStep('codex', 'cancelled');
    await handle?.cancel();
  }

  /** Quit is the one event that takes a download or a sign-in away, with the staging tree and the agent they spawned. */
  cancelForQuit(): void {
    const acquisition = this.acquisition;
    if (acquisition !== undefined) {
      this.model.cancelRun(acquisition.run);
      acquisition.controller.abort(new Error('onlook is quitting'));
    }
    const owner = this.login;
    if (owner === undefined) return;
    this.model.signInCancelled(owner.login);
    // The quit teardown is synchronous and capped; this only has to reach the agent before the process goes.
    void owner.handle?.cancel().catch(() => undefined);
  }

  private readyStillHolds(): boolean {
    if (!this.model.isReady()) return false;
    const root = codexInstallRoot();
    const resolved = resolveCodex(root);
    if (resolved !== null && checkHealth(resolved, root).ok) return true;
    this.model.copyMissing();
    return false;
  }

  private startAcquisition(mode: 'silent' | 'explicit', installedRoot?: string): Promise<void> {
    const operation: CodexOperation = installedRoot !== undefined ? 'check' : mode === 'explicit' ? 'install' : 'restore';
    const run = this.model.start(operation, mode);
    if (run === undefined) return this.acquisition?.promise ?? Promise.resolve();
    const completion = Promise.withResolvers<void>();
    const owner: Acquisition = { run, promise: completion.promise, controller: new AbortController() };
    this.acquisition = owner;
    void (installedRoot === undefined ? this.acquire(owner) : this.runValidation(installedRoot, run, 'acquisition'))
      .catch((error: unknown) => this.failedUnexpectedly(run, error))
      .finally(() => {
        this.model.closeRun(run);
        if (this.acquisition === owner) this.acquisition = undefined;
        completion.resolve();
      });
    return owner.promise;
  }

  private failedUnexpectedly(run: CodexRun, error: unknown): void {
    if (!this.model.isCurrent(run)) return;
    logger.warn('setup threw', { error });
    this.failSetup(run, { status: 'failed', message: t('onboarding.setup.codex.setupFailed.title') }, { error });
  }

  private failSetup(run: CodexRun, state: CodexFailureState, failure: SetupFailureInput): void {
    if (!this.model.isCurrent(run)) return;
    this.model.failed(run, state);
    recordCodexSetupState(state.status, { ...(state.message === undefined ? {} : { message: state.message }), failure, operation: run.operation });
  }

  private async acquire({ run, controller }: Acquisition): Promise<void> {
    const cacheRoot = codexCacheRoot();
    const root = codexInstallRoot();
    logger.info('setup', { cache_root: cacheRoot, install_root: root, operation: run.operation });

    const acquired = await (this.options.acquire ?? acquireCodex)({
      cacheRoot,
      force: run.force,
      signal: controller.signal,
      onProgress: ({ receivedBytes, totalBytes }) => {
        this.model.progressed(run, receivedBytes, totalBytes);
      },
    });
    if (!this.model.isCurrent(run)) return;

    if (acquired.outcome === 'unsupported') {
      logger.warn('setup unsupported', { message: acquired.message });
      this.failSetup(run, { status: 'unsupported', message: t('onboarding.setup.codex.detail.unsupported', { platform: hostPlatform(), arch: process.arch }) }, { detail: 'unsupported' });
      return;
    }
    if (acquired.outcome === 'failed') {
      logger.warn('setup failed', { failure: acquired.failure, operation: run.operation, message: acquired.message });
      this.failSetup(run, { status: 'failed', message: t(ACQUIRE_DETAIL[acquired.failure]) }, { detail: acquired.failure, error: acquired.message });
      return;
    }
    if (acquired.outcome === 'broken') {
      logger.warn('download unusable', { message: acquired.message });
      this.failSetup(run, { status: 'broken', message: t('onboarding.setup.codex.detail.unusable') }, { detail: 'broken', error: acquired.message });
      return;
    }
    logger.info(acquired.downloaded ? 'binary downloaded' : 'binary reused', { root: acquired.root, bin: acquired.bin });
    this.model.downloaded(run, acquired.bin);

    await this.runValidation(acquired.root, run, 'acquisition');
  }

  /** `broken` and `outdated` offer a re-download, so only what a re-download fixes lands there. */
  private async runValidation(root: string, run: CodexRun, origin: 'login' | 'acquisition'): Promise<void> {
    if (!this.model.publishes(run)) return;
    try {
      const result = await (this.options.validate ?? validateCodex)({ root });
      if (!this.model.isCurrent(run)) return;
      // Read after the wait and before the verdict settles the run: a tap on Set up in between adopted this operation.
      const announces = origin === 'login' || this.model.isExplicit(run);
      logger.info('validation result', { outcome: result.outcome });
      if (result.outcome === 'ok') {
        const published = this.model.validated(run, {
          ...(result.email === undefined ? {} : { email: result.email }),
          ...(result.plan === undefined ? {} : { plan: result.plan }),
        });
        if (!published) return;
        if (announces) recordAgentSetupStep('codex', 'connected', origin === 'login' ? {} : { operation: run.operation });
        // Counted on its own: a restore nobody asked for is the recovery this ticket added (ONL-3405).
        else if (run.operation === 'restore') recordAgentSetupStep('codex', 'restored', { operation: run.operation });
      } else if (result.outcome === 'signed-out') {
        this.model.reportedSignedOut(run, result.message);
      }
      else if (result.outcome === 'outdated') {
        this.failSetup(run, { status: 'outdated', message: t('onboarding.setup.codex.detail.outdated', { version: result.version ?? '', floor: CODEX_VERSION }) }, { detail: 'outdated' });
      } else if (result.outcome === 'failed') {
        logger.warn('validation failed', { failure: result.failure, exitCode: result.exitCode, signal: result.signal, stderr: result.message });
        this.failSetup(run, { status: 'failed', message: detail(result.failure === undefined ? undefined : VALIDATION_DETAIL[result.failure]) }, { detail: result.failure, error: result.message, exitCode: result.exitCode });
      } else {
        logger.warn('validation broken', { failure: result.failure, exitCode: result.exitCode, signal: result.signal, stderr: result.message });
        this.failSetup(run, { status: 'broken', message: detail(result.failure === 'exited' ? 'onboarding.setup.codex.detail.crashed' : result.failure === undefined ? undefined : VALIDATION_DETAIL[result.failure]) }, { detail: result.failure ?? 'broken', error: result.message, exitCode: result.exitCode });
      }
    } catch (error) {
      if (!this.model.isCurrent(run)) return;
      logger.warn('validation failed', { failure: 'connection', stderr: messageOf(error) });
      this.failSetup(run, { status: 'failed', message: t('onboarding.setup.codex.detail.connection') }, { error });
    }
  }

  /** Rewrites the user's real `~/.codex/auth.json` from scratch, keys included; no backup is taken and the `signed-out` copy says so (ONL-2102). */
  private async runSignIn(owner: LoginOwner, browserId?: string): Promise<void> {
    if (!this.model.ownsLogin(owner.login)) return;
    try {
      if (this.acquisition !== undefined) await this.acquisition.promise;
      if (!this.model.ownsLogin(owner.login)) return;
      const root = codexInstallRoot();
      const handle = await (this.options.startLogin ?? startChatGptLogin)({ root });
      void handle.completed.catch(() => undefined);
      if (!this.model.ownsLogin(owner.login)) {
        await handle.cancel();
        return;
      }
      owner.handle = handle;
      this.model.signInOpened(owner.login, handle.authUrl);
      const openDefault = this.options.openExternal ?? ((url: string) => shell.openExternal(url));
      if (browserId === undefined) await openDefault(handle.authUrl);
      else {
        const openIn = this.options.openInBrowser ?? ((id: string, url: string) => browserAccess.open(id, url));
        // A browser picked from a list read earlier may be gone; the page still opens, in the default one.
        await openIn(browserId, handle.authUrl).catch(() => {
          if (this.model.ownsLogin(owner.login)) return openDefault(handle.authUrl);
        });
      }
      const outcome = await handle.completed;
      if (!this.model.ownsLogin(owner.login)) return;
      if (!outcome.success) {
        this.loginFallback(owner, outcome.error ?? 'sign-in did not complete');
        return;
      }
      const run = this.model.signInValidating(owner.login);
      if (run === undefined) return;
      await this.runValidation(root, run, 'login');
      this.model.signInEnded(owner.login);
    } catch (error) {
      if (!this.model.ownsLogin(owner.login)) return;
      await owner.handle?.cancel().catch(() => undefined);
      this.loginFallback(owner, messageOf(error));
    }
  }

  private loginFallback(owner: LoginOwner, message: string): void {
    if (!this.model.ownsLogin(owner.login)) return;
    this.model.signInFailed(owner.login, message);
    recordAgentSetupStep('codex', 'fallback', { outcome: 'failed', failure: { error: message } });
  }
}

function messageOf(error: unknown): string {
  if (typeof error === 'string') return error;
  const message = (error as { message?: unknown } | undefined)?.message;
  return typeof message === 'string' ? message : String(error);
}

let host: CodexHost | undefined;

function hasPreviousInstall(): boolean {
  const cacheRoot = codexCacheRoot();
  try {
    return readdirSync(cacheRoot, { withFileTypes: true }).some((entry) => {
      if (!entry.isDirectory() || !/^codex-\d+\.\d+\.\d+$/.test(entry.name)) return false;
      if (entry.name === `codex-${CODEX_VERSION}`) return false;
      const root = join(cacheRoot, entry.name);
      return checkHealth(resolveCodex(root), root).ok;
    });
  } catch {
    return false;
  }
}

/** `false` offers setup instead of starting a session with no runtime; a copy that is there starts one, whatever its last check said. */
export async function prepareCodexForSession(): Promise<void | false> {
  if (devSwitches.codexRoot !== undefined) return;
  await host?.preCheck();
  const root = codexInstallRoot();
  if (!checkHealth(resolveCodex(root), root).ok) return false;
}

export function codexSetupStatus(): CodexSetupStatus | undefined {
  return host?.current().status;
}

export function checkCodexSetup(): Promise<void> {
  return host?.preCheck() ?? Promise.resolve();
}

export function cancelCodexSetupForQuit(): void {
  host?.cancelForQuit();
}

export function registerCodexHost(options: CodexHostOptions = {}): CodexHost {
  host = new CodexHost(options);
  handle(
    IPC_INVOKE.codexStatus,
    (): CodexSetupState => host?.current() ?? { status: 'unsupported', message: '' },
  );
  handle(IPC_INVOKE.codexInstall, () => host?.install() ?? { accepted: false });
  handle(
    IPC_INVOKE.codexSignIn,
    (_event, request: { entryPoint?: SetupEntryPoint; browserId?: unknown } = {}) =>
      host?.signIn(request.entryPoint, typeof request.browserId === 'string' ? request.browserId : undefined) ?? { accepted: false },
  );
  handle(IPC_INVOKE.codexSignInCancel, async () => {
    await host?.cancelSignIn();
  });
  return host;
}
