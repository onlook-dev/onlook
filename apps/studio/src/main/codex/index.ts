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
import { CodexSetupMachine, type CodexFailureState } from './machine.js';
import { CODEX_VERSION, codexCacheRoot, codexInstallRoot } from './paths.js';
import { validateCodex, type ValidationFailure } from './validate.js';
import { log } from '../log/index.js';
import { hostPlatform } from '../env/platform.js';
import { devSwitches } from '../env/dev-switches.js';
import { hasCodexSetupConsent, rememberCodexSetupConsent } from './consent.js';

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

interface AcquisitionOwner {
  kind: 'acquisition';
  phase: 'acquiring' | 'downloading' | 'validating' | 'failed' | 'cancelled' | 'settled';
  mode: 'silent' | 'explicit';
  promise: Promise<void>;
  controller: AbortController;
  retry: 'reuse' | 'replace';
  operation: 'install' | 'restore' | 'check';
  failureState?: CodexFailureState;
}

type Installation =
  | { phase: 'not-installed' | 'ready' | 'missing-after-setup' }
  | { phase: 'installing' | 'restoring'; owner: AcquisitionOwner }
  | { phase: 'failed'; retry: 'reuse' | 'replace'; operation: AcquisitionOwner['operation']; state?: CodexFailureState };

type LoginPhase =
  | { phase: 'starting' }
  | { phase: 'active'; handle: LoginHandle }
  | { phase: 'validating' }
  | { phase: 'cancelled' }
  | { phase: 'settled' };

interface LoginOwner {
  kind: 'login';
  state: LoginPhase;
  promise: Promise<void>;
}

type SetupOwner = AcquisitionOwner | LoginOwner;

// The same browsers the Claude sign-in offers; ChatGPT's page opens in the one picked.
const browserAccess = createClaudeBrowsers();

class CodexHost {
  private readonly options: CodexHostOptions;
  private readonly machine: CodexSetupMachine;
  private readonly onState: CodexHostOptions['onState'];
  private installation: Installation = { phase: 'not-installed' };
  private login: LoginOwner | undefined;

  constructor(options: CodexHostOptions = {}) {
    this.options = options;
    this.onState = options.onState;
    this.machine = new CodexSetupMachine({
      emit: (state) => {
        broadcastToRenderers(IPC_EMIT.codexState, state);
        this.onState?.(state);
      },
    });
  }

  current(): CodexSetupState {
    const pinned = pinnedSetup();
    if (pinned !== undefined) return pinned;
    return this.machine.current();
  }

  private get acquisition(): AcquisitionOwner | undefined {
    return 'owner' in this.installation ? this.installation.owner : undefined;
  }

  requiresSetup(): boolean {
    return this.installation.phase === 'failed';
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
    const installed = resolved !== null && checkHealth(resolved, root).ok;
    if (this.installation.phase === 'failed' && this.installation.operation === 'restore') {
      const state = this.installation.state;
      if (state !== undefined && this.machine.current() !== state) this.machine.failure(state);
      return;
    }
    if (installed || hasPreviousInstall()) rememberCodexSetupConsent();
    if (!installed) {
      if (!hasCodexSetupConsent()) return;
      if (this.installation.phase === 'failed') return;
      this.installation = { phase: 'missing-after-setup' };
    }
    if (installed) this.machine.binaryResolved(resolved.bin);

    await this.startAcquisition('silent', installed ? root : undefined);
  }

  install(): { accepted: boolean } {
    if (pinnedSetup() !== undefined) return { accepted: true };
    if (this.login !== undefined) return { accepted: true };
    const owner = this.acquisition;
    if (owner !== undefined) {
      if (owner.phase === 'cancelled') return { accepted: false };
      if (owner.mode === 'silent') {
        owner.mode = 'explicit';
        this.machine.validating();
      }
      return { accepted: true };
    }
    if (this.readyStillHolds()) return { accepted: true };
    recordAgentSetupStep('codex', 'install_started');
    const status = this.machine.current().status;
    const retry = status === 'broken' || status === 'outdated' ||
      (this.installation.phase === 'failed' && this.installation.retry === 'replace') ? 'replace' : 'reuse';
    void this.startAcquisition('explicit', undefined, retry);
    return { accepted: true };
  }

  signIn(entryPoint?: SetupEntryPoint, browserId?: string): { accepted: boolean } {
    if (pinnedSetup() !== undefined) return { accepted: true };
    if (this.login !== undefined) return { accepted: true };
    const completion = Promise.withResolvers<void>();
    const owner: LoginOwner = { kind: 'login', state: { phase: 'starting' }, promise: completion.promise };
    this.login = owner;
    recordAgentSetupStep('codex', 'sign_in_started', entryPoint === undefined ? {} : { entryPoint });
    this.machine.signingIn();
    void this.runSignIn(owner, browserId)
      .catch((error: unknown) => this.loginFallback(owner, messageOf(error)))
      .finally(() => {
        if (this.login === owner) this.login = undefined;
        completion.resolve();
      });
    return { accepted: true };
  }

  private readyStillHolds(): boolean {
    if (!this.machine.isReady()) return false;
    const root = codexInstallRoot();
    const resolved = resolveCodex(root);
    if (resolved !== null && checkHealth(resolved, root).ok) return true;
    this.installation = { phase: 'missing-after-setup' };
    this.machine.installationLost();
    return false;
  }

  private isCurrent(owner: SetupOwner): boolean {
    return owner.kind === 'acquisition'
      ? this.acquisition === owner && owner.phase !== 'cancelled'
      : this.login === owner && owner.state.phase !== 'cancelled';
  }

  private owns(owner: SetupOwner): boolean {
    return this.isCurrent(owner) && (owner.kind === 'login' || this.login === undefined);
  }

  private startAcquisition(mode: AcquisitionOwner['mode'], installedRoot?: string, retry: AcquisitionOwner['retry'] = 'reuse'): Promise<void> {
    const completion = Promise.withResolvers<void>();
    const root = codexInstallRoot();
    const operation = installedRoot !== undefined ? 'check' : hasCodexSetupConsent() && !checkHealth(resolveCodex(root), root).ok ? 'restore' : 'install';
    const owner: AcquisitionOwner = {
      kind: 'acquisition',
      phase: installedRoot === undefined ? 'acquiring' : 'validating',
      mode,
      promise: completion.promise,
      controller: new AbortController(),
      retry,
      operation,
    };
    this.installation = { phase: operation === 'restore' ? 'restoring' : 'installing', owner };
    void (installedRoot === undefined ? this.run(owner) : this.validate(installedRoot, owner))
      .catch((error: unknown) => this.failedUnexpectedly(owner, error))
      .finally(() => {
        if (this.acquisition === owner) {
          if (owner.phase === 'cancelled' || owner.phase === 'failed') {
            this.installation = {
              phase: 'failed', retry: owner.retry,
              operation: owner.phase === 'cancelled' ? 'restore' : owner.operation,
              ...(owner.failureState === undefined ? {} : { state: owner.failureState }),
            };
          } else {
            this.installation = { phase: 'ready' };
          }
        }
        owner.phase = 'settled';
        completion.resolve();
      });
    return owner.promise;
  }

  private failedUnexpectedly(owner: AcquisitionOwner, error: unknown): void {
    if (this.acquisition !== owner || owner.phase === 'cancelled') return;
    logger.warn('setup threw', { error });
    this.failSetup(owner, { status: 'failed', message: t('onboarding.setup.codex.setupFailed.title') }, { error });
  }

  private failSetup(owner: SetupOwner, state: CodexFailureState, failure: SetupFailureInput): void {
    if (!this.isCurrent(owner)) return;
    if (owner.kind === 'acquisition') {
      owner.phase = 'failed';
      owner.failureState = state;
      if (state.status === 'broken' || state.status === 'outdated') owner.retry = 'replace';
    }
    recordCodexSetupState(state.status, state.message, failure);
    if (this.owns(owner)) this.machine.failure(state);
  }

  async cancelSignIn(): Promise<void> {
    const owner = this.login;
    if (owner === undefined) {
      const acquisition = this.acquisition;
      if (acquisition !== undefined) {
        acquisition.phase = 'cancelled';
        acquisition.controller.abort();
        this.machine.cancelled();
        await acquisition.promise;
      }
      checkSetupAbandoned('codex');
      return;
    }
    if (owner.state.phase !== 'starting' && owner.state.phase !== 'active') return;
    const handle = owner.state.phase === 'active' ? owner.state.handle : undefined;
    owner.state = { phase: 'cancelled' };
    recordAgentSetupStep('codex', 'cancelled');
    this.machine.signedOut();
    await handle?.cancel();
  }

  private async run(owner: AcquisitionOwner): Promise<void> {
    const cacheRoot = codexCacheRoot();
    const root = codexInstallRoot();
    logger.info('setup', { cache_root: cacheRoot, install_root: root });

    this.machine.checking();
    const acquired = await (this.options.acquire ?? acquireCodex)({
      cacheRoot,
      force: owner.retry === 'replace',
      signal: owner.controller.signal,
      onProgress: ({ receivedBytes, totalBytes }) => {
        if (!this.owns(owner) || (owner.phase !== 'acquiring' && owner.phase !== 'downloading')) return;
        if (owner.phase === 'acquiring') {
          owner.phase = 'downloading';
          this.machine.downloading();
        }
        this.machine.progress(receivedBytes, totalBytes);
      },
    });
    if (this.acquisition !== owner || owner.phase === 'cancelled') return;

    if (acquired.outcome === 'unsupported') {
      logger.warn('setup unsupported', { message: acquired.message });
      this.failSetup(owner, { status: 'unsupported', message: t('onboarding.setup.codex.detail.unsupported', { platform: hostPlatform(), arch: process.arch }) }, { detail: 'unsupported' });
      return;
    }
    if (acquired.outcome === 'failed') {
      logger.warn('setup failed', { failure: acquired.failure, message: acquired.message });
      this.failSetup(owner, { status: 'failed', message: t(ACQUIRE_DETAIL[acquired.failure]) }, { detail: acquired.failure, error: acquired.message });
      return;
    }
    if (acquired.outcome === 'broken') {
      logger.warn('download unusable', { message: acquired.message });
      this.failSetup(owner, { status: 'broken', message: t('onboarding.setup.codex.detail.unusable') }, { detail: 'broken', error: acquired.message });
      return;
    }
    logger.info(acquired.downloaded ? 'binary downloaded' : 'binary reused', { root: acquired.root, bin: acquired.bin });
    owner.retry = 'reuse';
    rememberCodexSetupConsent();
    this.machine.binaryResolved(acquired.bin);

    owner.phase = 'validating';
    await this.validate(acquired.root, owner);
  }

  /** `broken` and `outdated` offer a re-download, so only what a re-download fixes lands there. */
  private async validate(root: string, owner: SetupOwner): Promise<void> {
    if (!this.owns(owner)) return;
    if (owner.kind === 'login' || owner.mode === 'explicit') this.machine.validating();
    try {
      const result = await (this.options.validate ?? validateCodex)({ root });
      if (!this.isCurrent(owner)) return;
      logger.info('validation result', { outcome: result.outcome });
      if (result.outcome === 'ok') {
        if (!this.owns(owner)) return;
        if (owner.kind === 'login') this.installation = { phase: 'ready' };
        this.machine.ready({
          ...(result.email === undefined ? {} : { email: result.email }),
          ...(result.plan === undefined ? {} : { plan: result.plan }),
        });
        if (owner.kind === 'login' || owner.mode === 'explicit') recordAgentSetupStep('codex', 'connected');
      } else if (result.outcome === 'signed-out') {
        if (this.owns(owner)) this.machine.signedOut(result.message);
      }
      else if (result.outcome === 'outdated') {
        this.failSetup(owner, { status: 'outdated', message: t('onboarding.setup.codex.detail.outdated', { version: result.version ?? '', floor: CODEX_VERSION }) }, { detail: 'outdated' });
      } else if (result.outcome === 'failed') {
        logger.warn('validation failed', { failure: result.failure, exitCode: result.exitCode, signal: result.signal, stderr: result.message });
        this.failSetup(owner, { status: 'failed', message: detail(result.failure === undefined ? undefined : VALIDATION_DETAIL[result.failure]) }, { detail: result.failure, error: result.message, exitCode: result.exitCode });
      } else {
        logger.warn('validation broken', { failure: result.failure, exitCode: result.exitCode, signal: result.signal, stderr: result.message });
        this.failSetup(owner, { status: 'broken', message: detail(result.failure === 'exited' ? 'onboarding.setup.codex.detail.crashed' : result.failure === undefined ? undefined : VALIDATION_DETAIL[result.failure]) }, { detail: result.failure ?? 'broken', error: result.message, exitCode: result.exitCode });
      }
    } catch (error) {
      if (!this.isCurrent(owner)) return;
      logger.warn('validation failed', { failure: 'connection', stderr: messageOf(error) });
      this.failSetup(owner, { status: 'failed', message: t('onboarding.setup.codex.detail.connection') }, { error });
    }
  }

  /** Rewrites the user's real `~/.codex/auth.json` from scratch, keys included; no backup is taken and the `signed-out` copy says so (ONL-2102). */
  private async runSignIn(owner: LoginOwner, browserId?: string): Promise<void> {
    if (!this.owns(owner)) return;
    try {
      if (this.acquisition !== undefined) await this.acquisition.promise;
      if (!this.owns(owner)) return;
      const root = codexInstallRoot();
      const handle = await (this.options.startLogin ?? startChatGptLogin)({ root });
      void handle.completed.catch(() => undefined);
      if (!this.owns(owner)) {
        await handle.cancel();
        return;
      }
      owner.state = { phase: 'active', handle };
      this.machine.signingIn(handle.authUrl);
      if (!this.owns(owner)) return;
      const openDefault = this.options.openExternal ?? ((url: string) => shell.openExternal(url));
      if (browserId === undefined) await openDefault(handle.authUrl);
      else {
        const openIn = this.options.openInBrowser ?? ((id: string, url: string) => browserAccess.open(id, url));
        // A browser picked from a list read earlier may be gone; the page still opens, in the default one.
        await openIn(browserId, handle.authUrl).catch(() => {
          if (this.owns(owner)) return openDefault(handle.authUrl);
        });
      }
      const outcome = await handle.completed;
      if (!this.owns(owner)) return;
      if (!outcome.success) {
        this.loginFallback(owner, outcome.error ?? 'sign-in did not complete');
        return;
      }
      owner.state = { phase: 'validating' };
      await this.validate(root, owner);
      if (this.owns(owner)) owner.state = { phase: 'settled' };
    } catch (error) {
      if (!this.owns(owner)) return;
      if (owner.state.phase === 'active') await owner.state.handle.cancel().catch(() => undefined);
      this.loginFallback(owner, messageOf(error));
    }
  }

  private loginFallback(owner: LoginOwner, message: string): void {
    if (!this.owns(owner)) return;
    owner.state = { phase: 'settled' };
    this.machine.signedOut(message);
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

export async function prepareCodexForSession(): Promise<void | false> {
  if (devSwitches.codexRoot !== undefined) return;
  await host?.preCheck();
  if (host?.requiresSetup()) return false;
  const status = host?.current().status;
  if (status === 'failed' || status === 'broken' || status === 'outdated' || status === 'unsupported') return false;
  const root = codexInstallRoot();
  if (!checkHealth(resolveCodex(root), root).ok) return false;
}

export function codexSetupStatus(): CodexSetupStatus | undefined {
  return host?.current().status;
}

export function startCodexBootPreCheck(): void {
  void host?.preCheck();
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
