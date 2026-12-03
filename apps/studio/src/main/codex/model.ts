import { IDLE_CODEX_SETUP_STATE, type CodexSetupState } from '@studio/events';

import { readCodexSetupConsent, writeCodexSetupConsent } from './consent.js';

export interface CodexSetupModelOptions {
  emit: (next: CodexSetupState) => void;
}

export interface CodexAccount {
  email?: string;
  plan?: string;
}

export type CodexFailureState = Extract<CodexSetupState, { status: 'failed' | 'broken' | 'outdated' | 'unsupported' }>;

/** `check` validates a copy already on disk, `restore` re-downloads one an earlier setup had, `install` is a download the designer asked for. */
export type CodexOperation = 'check' | 'restore' | 'install';

export type CodexPhase =
  | 'not-installed'
  | 'missing-after-setup'
  | 'installed'
  | 'ready'
  | 'failed'
  | 'checking'
  | 'restoring'
  | 'installing';

type Retry = 'reuse' | 'replace';

/** The identity a caller carries while its operation runs; a result is applied only while the model still holds this id. */
export interface CodexRun {
  readonly id: number;
  readonly operation: CodexOperation;
  readonly force: boolean;
}

export interface CodexLogin {
  readonly id: number;
}

type Settled =
  | { phase: 'not-installed' | 'missing-after-setup' | 'installed' }
  | { phase: 'ready'; account: CodexAccount }
  | { phase: 'failed'; failure: CodexFailureState; operation: CodexOperation; retry: Retry };

interface Working {
  readonly run: CodexRun;
  mode: 'silent' | 'explicit';
  stage: 'starting' | 'downloading' | 'validating';
  /** Held until a download settles it: a replacement this operation never managed to fetch is still owed. */
  retry: Retry;
  percent?: number;
  /** A silent operation shows no validating step, so its last download stays on screen until it settles. */
  fetched: boolean;
  readonly resume: Settled;
}

type Login =
  | { phase: 'none' }
  | { phase: 'starting' | 'active' | 'validating' | 'done'; id: number; authUrl?: string };

/** `signed-out` keeps the device-auth line it was decided with: a later download never rewrites a card already on screen. */
type Auth =
  | { kind: 'unknown' | 'signed-in' }
  | { kind: 'signed-out'; message?: string; command?: string };

const WORKING_PHASE: Record<CodexOperation, CodexPhase> = {
  check: 'checking',
  restore: 'restoring',
  install: 'installing',
};

export function codexDeviceAuthCommand(bin: string): string {
  const path = /[\s"'\\]/.test(bin) ? `'${bin.replace(/'/g, "'\\''")}'` : bin;
  return `${path} login --device-auth`;
}

/** The one place ChatGPT setup's phase lives: what the installation is, which operation owns it, and what the designer is shown. */
export class CodexSetupModel {
  private readonly emit: (next: CodexSetupState) => void;
  private settled: Settled = { phase: 'not-installed' };
  private working: Working | undefined;
  private login: Login = { phase: 'none' };
  private auth: Auth = { kind: 'unknown' };
  private command: string | undefined;
  private granted = false;
  private runs = 0;
  private published: CodexSetupState = IDLE_CODEX_SETUP_STATE;

  constructor(options: CodexSetupModelOptions) {
    this.emit = options.emit;
  }

  current(): CodexSetupState {
    return this.published;
  }

  phase(): CodexPhase {
    return this.working === undefined ? this.settled.phase : WORKING_PHASE[this.working.run.operation];
  }

  isReady(): boolean {
    return this.phase() === 'ready';
  }

  /** A failed download or restore waits for Set up; a failed check revalidates the copy that is still there. */
  awaitsSetup(): boolean {
    return this.settled.phase === 'failed' && this.settled.operation !== 'check';
  }

  isCurrent(run: CodexRun): boolean {
    return this.working?.run.id === run.id;
  }

  isExplicit(run: CodexRun): boolean {
    return this.isCurrent(run) && this.working?.mode === 'explicit';
  }

  /** A login owns the whole surface: an operation underneath it runs, but publishes nothing (ONL-3107). */
  ownsLogin(login: CodexLogin): boolean {
    return this.login.phase !== 'none' && this.login.phase !== 'done' && this.login.id === login.id;
  }

  hasConsent(): boolean {
    this.granted ||= readCodexSetupConsent();
    return this.granted;
  }

  grantConsent(): void {
    if (this.granted) return;
    this.granted = true;
    writeCodexSetupConsent();
  }

  binaryFound(bin: string): void {
    this.command = codexDeviceAuthCommand(bin);
  }

  /** The copy a previous setup validated is gone, outside any operation. */
  copyMissing(): void {
    if (this.working !== undefined || this.settled.phase === 'failed') return;
    this.move(this.hasConsent() ? { phase: 'missing-after-setup' } : { phase: 'not-installed' });
  }

  start(operation: CodexOperation, mode: Working['mode']): CodexRun | undefined {
    if (this.working !== undefined) return undefined;
    this.runs += 1;
    const retry: Retry = this.settled.phase === 'failed' ? this.settled.retry : 'reuse';
    const run: CodexRun = { id: this.runs, operation, force: operation !== 'check' && retry === 'replace' };
    this.working = {
      run,
      mode,
      // A check has nothing to download: it starts where an acquisition ends.
      stage: operation === 'check' ? 'validating' : 'starting',
      retry,
      fetched: false,
      resume: this.settled,
    };
    this.announce();
    return run;
  }

  /** A tap on Set up over a silent operation adopts it rather than starting a second one. */
  reveal(run: CodexRun): void {
    if (!this.isCurrent(run) || this.working?.mode !== 'silent') return;
    this.working.mode = 'explicit';
    this.announce();
  }

  /** One call per downloaded chunk: the whole-percent dedupe is what keeps that off the IPC broadcast. */
  progressed(run: CodexRun, receivedBytes: number, totalBytes?: number): void {
    const working = this.working;
    if (working === undefined || !this.isCurrent(run) || working.stage === 'validating') return;
    const percent = totalBytes === undefined || totalBytes <= 0
      ? undefined
      : Math.max(0, Math.min(100, Math.floor((receivedBytes / totalBytes) * 100)));
    if (working.stage === 'downloading' && working.percent === percent) return;
    working.stage = 'downloading';
    working.fetched = true;
    working.percent = percent;
    this.announce();
  }

  downloaded(run: CodexRun, bin: string): void {
    const working = this.working;
    if (working === undefined || !this.isCurrent(run)) return;
    working.stage = 'validating';
    working.retry = 'reuse';
    this.command = codexDeviceAuthCommand(bin);
    this.grantConsent();
    this.announce();
  }

  /** Only a validation that answered marks ready, and only while nothing else owns the surface. */
  validated(run: CodexRun, account: CodexAccount): boolean {
    if (!this.publishes(run)) return false;
    this.auth = { kind: 'signed-in' };
    this.conclude({ phase: 'ready', account });
    return true;
  }

  /** The copy ran and answered: it works, and nobody is signed in to it. */
  reportedSignedOut(run: CodexRun, message?: string): void {
    if (!this.publishes(run)) return;
    this.auth = this.signedOut(message);
    this.conclude({ phase: 'installed' });
  }

  failed(run: CodexRun, failure: CodexFailureState): void {
    const working = this.working;
    if (working === undefined || !this.isCurrent(run)) return;
    const replaces = failure.status === 'broken' || failure.status === 'outdated';
    this.conclude({
      phase: 'failed',
      failure,
      operation: run.operation,
      retry: replaces ? 'replace' : working.retry,
    });
  }

  /** Quit, or the agent being switched away: the phase the operation interrupted comes back. */
  cancelRun(run: CodexRun): void {
    this.closeRun(run);
  }

  /** An operation that ended without a verdict of its own leaves nothing learned behind. */
  closeRun(run: CodexRun): void {
    const working = this.working;
    if (working === undefined || !this.isCurrent(run)) return;
    this.conclude(working.resume);
  }

  signInStarted(): CodexLogin | undefined {
    if (this.login.phase !== 'none') return undefined;
    this.runs += 1;
    this.login = { phase: 'starting', id: this.runs };
    this.announce();
    return { id: this.runs };
  }

  signInOpened(login: CodexLogin, authUrl: string): void {
    if (!this.ownsLogin(login) || this.login.phase !== 'starting') return;
    this.login = { phase: 'active', id: login.id, authUrl };
    this.announce();
  }

  /** The browser answered: the login's own validation takes the surface from the sign-in card. */
  signInValidating(login: CodexLogin): CodexRun | undefined {
    if (!this.ownsLogin(login) || this.login.phase !== 'active') return undefined;
    const run = this.start('check', 'explicit');
    if (run === undefined) return undefined;
    this.login = { phase: 'validating', id: login.id };
    this.announce();
    return run;
  }

  /** `false`: the login is past the point a dismissal can take back, and its validation stays authoritative. */
  signInCancelled(login: CodexLogin): boolean {
    if (!this.ownsLogin(login) || this.login.phase === 'validating') return false;
    this.login = { phase: 'done', id: login.id };
    this.auth = this.signedOut();
    this.announce();
    return true;
  }

  signInFailed(login: CodexLogin, message: string): void {
    if (!this.ownsLogin(login)) return;
    this.login = { phase: 'done', id: login.id };
    this.auth = this.signedOut(message);
    this.announce();
  }

  signInEnded(login: CodexLogin): void {
    if (!this.ownsLogin(login)) return;
    this.login = { phase: 'done', id: login.id };
    this.announce();
  }

  signInReleased(login: CodexLogin): void {
    if (this.login.phase === 'none' || this.login.id !== login.id) return;
    this.login = { phase: 'none' };
    this.announce();
  }

  private signedOut(message?: string): Auth {
    return {
      kind: 'signed-out',
      ...(message === undefined ? {} : { message }),
      ...(this.command === undefined ? {} : { command: this.command }),
    };
  }

  /** A result is published only while its run is current and no login holds the surface. */
  publishes(run: CodexRun): boolean {
    return this.isCurrent(run) && !this.loginHoldsSurface();
  }

  private loginHoldsSurface(): boolean {
    return this.login.phase !== 'none' && this.login.phase !== 'validating';
  }

  private conclude(next: Settled): void {
    this.working = undefined;
    this.move(next);
  }

  private move(next: Settled): void {
    this.settled = next;
    this.announce();
  }

  private announce(): void {
    const next = this.project();
    if (same(next, this.published)) return;
    this.published = next;
    this.emit(next);
  }

  private project(): CodexSetupState {
    const login = this.login;
    if (login.phase === 'starting' || login.phase === 'active') {
      return { status: 'signing-in', ...(login.authUrl === undefined ? {} : { authUrl: login.authUrl }) };
    }
    const working = this.working;
    if (working !== undefined && !this.loginHoldsSurface() && this.visible(working)) {
      if (working.stage === 'downloading' || (working.mode === 'silent' && working.fetched)) {
        return { status: 'downloading', ...(working.percent === undefined ? {} : { percent: working.percent }) };
      }
      return working.stage === 'validating' && working.mode === 'explicit'
        ? { status: 'validating' }
        : { status: 'checking' };
    }
    if (!this.loginHoldsSurface() && this.settled.phase === 'failed') return this.settled.failure;
    if (this.auth.kind === 'signed-out') {
      return {
        status: 'signed-out',
        ...(this.auth.message === undefined ? {} : { message: this.auth.message }),
        ...(this.auth.command === undefined ? {} : { command: this.auth.command }),
      };
    }
    if (this.settled.phase === 'ready') {
      return {
        status: 'ready',
        ...(this.settled.account.email === undefined ? {} : { email: this.settled.account.email }),
        ...(this.settled.account.plan === undefined ? {} : { plan: this.settled.account.plan }),
      };
    }
    return IDLE_CODEX_SETUP_STATE;
  }

  /** The launch check is the one operation the designer never sees: it reports only what it finds. */
  private visible(working: Working): boolean {
    return working.mode === 'explicit' || working.run.operation !== 'check';
  }
}

function same(a: CodexSetupState, b: CodexSetupState): boolean {
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (left[key] !== right[key]) return false;
  }
  return true;
}
