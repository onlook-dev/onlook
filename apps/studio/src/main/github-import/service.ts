import type { GithubBackend, GithubCredential } from './backend.js';
import type { GithubCloneFailure, GithubEntryPoint, GithubFailure, GithubImportCommand, GithubImportNotice, GithubImportState, GithubRecovery, GithubRepository } from '@studio/events';
import { listRemoteBranches } from './branches.js';
import { validCredential } from './git.js';
import { cloneRepository } from './clone.js';
import { log } from '../log/index.js';

const logger = log('github-import');

/** A clone past this is not stuck, it is big; the view says so rather than leaving the bar to explain itself. */
export const SLOW_CLONE_MS = 8000;

const FULL_NAME = /^[^/\s]{1,100}\/[^/\s]{1,100}$/;

/* Field by field, never spread: a field the cloud adds reaches the picker as presentation
   Studio did not design for, and `access` alone would grey a row and refuse its clone (ONL-3182). */
export function listedRepository(listing: GithubRepository): GithubRepository | undefined {
  if (listing === null || typeof listing !== 'object' || listing.canPull !== true) return undefined;
  if (!Number.isSafeInteger(listing.id) || typeof listing.fullName !== 'string' || !FULL_NAME.test(listing.fullName)) return undefined;
  const defaultBranch = typeof listing.defaultBranch === 'string' && listing.defaultBranch.length > 0 && listing.defaultBranch.length < 256 ? listing.defaultBranch : null;
  return {
    id: listing.id, fullName: listing.fullName, private: listing.private === true, defaultBranch,
    archived: listing.archived === true, canPull: true, canPush: listing.canPush === true,
  };
}

/** Every way a clone run ends: it finished, it failed, the person stopped it, or the account that owned it was replaced. */
type CloneOutcome = 'started' | 'done' | 'superseded' | GithubCloneFailure;

/** Why a `superseded` run had nobody left to answer it: a different account, nobody signed in, or GitHub import switched off. */
type SupersededReason = 'account' | 'signed_out' | 'disabled';

/* Studio primes the picker with `status`, `repositories` and `begin` by itself, so only these say a person moved on (ONL-3389). */
const PRESSED: ReadonlySet<GithubImportCommand['kind']> = new Set(['select', 'open', 'clone', 'list', 'cancel', 'leave', 'start', 'access']);

export interface GithubImportDeps {
  enabled(): boolean;
  backend(): GithubBackend | undefined;
  subject(): string | undefined;
  open(url: string): Promise<void>;
  parent(choice: 'onlook' | 'documents' | 'choose'): Promise<string | undefined>;
  existing(repository: GithubRepository): string | undefined;
  connectEvent(outcome: 'connected' | 'waiting' | 'no_connection', next: 'clone' | 'folder' | 'retry' | 'dismiss' | 'waiting', entryPoint: GithubEntryPoint): void;
  cloneEvent(outcome: CloneOutcome, entryPoint: GithubEntryPoint, reason?: SupersededReason): void;
  /** Sends the picker a notice the state gained after the request that would have carried it was answered (ONL-3389). */
  publishNotice?(notice: GithubImportNotice): void;
  creationEvent?(step: 'started' | 'abandoned'): void;
  cloned(path: string): void;
  clone?: typeof cloneRepository;
  branches?: (credential: Extract<GithubCredential, { status: 'ready' }>) => Promise<string[]>;
  now?: () => number;
}

interface Selection {
  repository: GithubRepository;
  branches: string[];
  existingPath?: string;
}

type SettledPhase =
  | { kind: 'idle' }
  | { kind: 'ready'; selection: Selection }
  | { kind: 'done'; selection: Selection; sourcePath: string; progress: number }
  | { kind: 'failed'; selection?: Selection; failure: GithubCloneFailure; recovery?: GithubRecovery };

type ImportPhase = SettledPhase
  | { kind: 'loading'; previous: SettledPhase }
  | { kind: 'cloning'; selection: Selection; destination: string; progress: number; startedAt: number };

interface ImportState {
  phase: ImportPhase;
  /** The line a dropped clone left, owed to the account that replaced the one which pressed Clone: no phase owns it, so it sits here for every reset to decide (ONL-3389). */
  owed?: { account: string; notice: GithubImportNotice };
}

/** What the import is resetting for: an account arriving, or the import closing under it — switched off, nobody signed in, or the Tab gone. */
type ResetCause = 'arrival' | 'closed';

type ConnectionAttempt = { kind: 'none' | 'finished' }
  | { kind: 'active'; entryPoint: GithubEntryPoint; outcome: 'connected' | 'waiting' | 'no_connection' };

/** What becomes of a run while it is in flight, written by whoever it happens to and read when the run reports (ONL-3389). */
interface CloneFate {
  /** A press is already waiting for this run, so that press is its answer and the run leaves no line behind. */
  answered: boolean;
  /** How the account session this run belongs to ended, written as Onlook notices: afterwards nothing can say which account left, or whether anyone did. */
  ended?: { reason: SupersededReason; account: string | undefined };
}

/** One clone, from its press to its last line of cleanup: the only owner allowed to write its result. */
interface CloneRun {
  id: number;
  controller: AbortController;
  fate: CloneFate;
  /** Settles once the run has stopped writing: its result, its cleanup and its event are all done. */
  running: Promise<void>;
}

/** What a credential the provider never issued leaves the person: a grant to restore, a repository to share, or only trying again. */
function credentialFailure(credential: GithubFailure): { failure: GithubCloneFailure; recovery?: GithubRecovery } {
  /* A credential the provider could not issue at all is nobody's permission to fix, so it opens neither door (ONL-3389). */
  if (credential.status === 'unavailable' || credential.status === 'invalid_request') return { failure: 'network' };
  return { failure: 'access', recovery: credential.status === 'reconnect' || credential.status === 'disconnected' ? 'reconnect' : 'access' };
}

export function createGithubImport(deps: GithubImportDeps) {
  const githubOff = (): GithubImportState => ({
    enabled: false, connection: { status: deps.subject() === undefined ? 'disconnected' : 'checking' }, repositories: [], branches: [], phase: 'idle', progress: 0,
  });
  let context: Pick<GithubImportState, 'enabled' | 'connection' | 'repositories' | 'destination' | 'destinationChoice'> = githubOff();
  let state: ImportState = { phase: { kind: 'idle' } };
  let account: string | undefined;
  let statusCheck: { kind: 'idle' } | { kind: 'pending'; owner: number; running: Promise<GithubImportState> } = { kind: 'idle' };
  let accountGeneration = 0;
  let generation = 0;
  let runs = 0;
  let run: CloneRun | undefined;
  let attempt: ConnectionAttempt = { kind: 'none' };
  let approval: 'none' | 'waiting' = 'none';
  let creationActive = false;

  const now = (): number => (deps.now ?? Date.now)();

  function snapshot(): GithubImportState {
    const settled = state.phase.kind === 'loading' ? state.phase.previous : state.phase;
    const selection = 'selection' in settled ? settled.selection : undefined;
    return {
      ...context,
      phase: state.phase.kind === 'ready' ? 'idle' : state.phase.kind,
      ...(settled.kind === 'cloning' ? { cloneStage: now() - settled.startedAt >= SLOW_CLONE_MS ? 'slow' as const : 'cloning' as const } : {}),
      repositoryId: selection?.repository.id,
      branches: selection?.branches ?? [],
      existingPath: selection?.existingPath,
      progress: 'progress' in settled ? settled.progress : 0,
      sourcePath: settled.kind === 'done' ? settled.sourcePath : undefined,
      failure: settled.kind === 'failed' ? settled.failure : undefined,
      recovery: settled.kind === 'failed' ? settled.recovery : undefined,
      notice: state.owed?.notice,
      connectionAttempted: attempt.kind !== 'none',
      waitingForApproval: approval === 'waiting',
    };
  }

  function reset(cause: ResetCause): void {
    abandonCreation();
    generation += 1;
    accountGeneration += 1;
    statusCheck = { kind: 'idle' };
    run?.controller.abort();
    account = deps.subject();
    const kept = cause === 'arrival' && state.owed !== undefined && state.owed.account === account ? state.owed : undefined;
    context = githubOff();
    state = { phase: { kind: 'idle' }, owed: kept };
    attempt = { kind: 'none' };
    approval = 'none';
  }

  function accountChanged(): boolean {
    if (account === deps.subject()) return false;
    endAccountSession(deps.subject() === undefined ? 'signed_out' : 'account');
    reset('arrival');
    return true;
  }

  /* Written by whatever ends the account session, because a run reporting afterwards sees only who is signed in by then (ONL-3389). */
  function endAccountSession(reason: SupersededReason): void {
    if (run === undefined || run.fate.ended !== undefined) return;
    run.fate.ended = { reason, account: deps.subject() };
  }

  /** Stops the clone that is running and waits for it to finish writing, so the next command starts from a settled phase. */
  async function stopRun(answering: boolean): Promise<void> {
    const stopping = run;
    if (stopping === undefined) return;
    if (answering) stopping.fate.answered = true;
    stopping.controller.abort();
    await stopping.running;
  }

  /* The run's own record of its session end answers first; a subject that changed with nothing to announce it is still read live (ONL-3389). */
  function supersededBy(signedInAs: string | undefined, fate: CloneFate): SupersededReason | undefined {
    if (fate.ended !== undefined) return fate.ended.reason;
    const subject = deps.subject();
    if (subject === undefined) return 'signed_out';
    if (subject !== signedInAs) return 'account';
    return deps.enabled() ? undefined : 'disabled';
  }

  /** The account a dropped run owes its line to: the one that replaced its owner, while they are still signed in and the import is still theirs to read (ONL-3389). */
  function owedAccount(fate: CloneFate): string | undefined {
    const subject = deps.subject();
    if (!deps.enabled()) return undefined;
    return fate.ended === undefined || fate.ended.account === subject ? subject : undefined;
  }

  function abandonCreation(): void {
    if (!creationActive) return;
    creationActive = false;
    deps.creationEvent?.('abandoned');
  }

  function settleStatusCheck(owner: number): void {
    if (statusCheck.kind === 'pending' && statusCheck.owner === owner) statusCheck = { kind: 'idle' };
  }

  function finish(next: 'clone' | 'folder' | 'retry' | 'dismiss' | 'waiting'): void {
    if (attempt.kind !== 'active') return;
    deps.connectEvent(attempt.outcome, next, attempt.entryPoint);
    attempt = { kind: 'finished' };
  }

  async function handle(command: GithubImportCommand): Promise<GithubImportState> {
    if (!deps.enabled() || deps.subject() === undefined) { endAccountSession(deps.subject() === undefined ? 'signed_out' : 'disabled'); reset('closed'); return snapshot(); }
    accountChanged();
    context = { ...context, enabled: true };
    const epoch = generation;
    const active = (): boolean => generation === epoch && account === deps.subject() && deps.enabled();
    if (command.kind === 'status' && (state.phase.kind === 'cloning' || (statusCheck.kind === 'pending' && (state.phase.kind === 'done' || state.phase.kind === 'failed')))) return snapshot();
    if (command.kind === 'status') {
      if (statusCheck.kind === 'pending') return statusCheck.running;
      const owner = accountGeneration;
      const current = (): boolean => owner === accountGeneration && account === deps.subject() && deps.enabled();
      const request = (async (): Promise<GithubImportState> => {
        try {
          const backend = deps.backend();
          const connection = backend === undefined ? { status: 'unavailable' as const, reason: 'not_configured' as const } : await backend.status();
          if (!current()) return githubOff();
          context = { ...context, connection };
          if (connection.status === 'connected') {
            approval = 'none';
            if (attempt.kind === 'active') attempt.outcome = 'connected';
          } else {
            const settled = state.phase.kind === 'loading' ? state.phase.previous : state.phase;
            const failedSelection = settled.kind === 'failed' && settled.failure === 'access' && settled.selection !== undefined;
            if (!failedSelection) {
              context = { ...context, repositories: [] };
              if (state.phase.kind === 'ready') state.phase = { kind: 'idle' };
            }
          }
        } catch {
          if (current() && context.connection.status === 'checking') context = { ...context, connection: { status: 'unavailable', reason: 'provider_unavailable' } };
        }
        return current() ? snapshot() : githubOff();
      })();
      statusCheck = { kind: 'pending', owner, running: request };
      void request.finally(() => settleStatusCheck(owner));
      return request;
    }
    if (command.kind === 'begin') {
      finish('dismiss');
      abandonCreation();
      generation += 1;
      const owner = generation;
      state.phase = { kind: 'idle' };
      if (command.entryPoint !== 'settings') {
        creationActive = true;
        deps.creationEvent?.('started');
      }
      await stopRun(PRESSED.has(command.kind));
      if (owner !== generation) return githubOff();
      if (account !== deps.subject() || !deps.enabled()) { abandonCreation(); return githubOff(); }
      return snapshot();
    }
    if (command.kind === 'cancel') {
      abandonCreation();
      await stopRun(PRESSED.has(command.kind));
      return active() ? snapshot() : githubOff();
    }
    if (command.kind === 'leave') {
      if (command.next === 'waiting') {
        if (context.connection.status === 'disconnected' || context.connection.status === 'forbidden') approval = 'waiting';
        if (attempt.kind === 'active' && attempt.outcome !== 'connected') attempt.outcome = 'waiting';
        return snapshot();
      }
      finish(command.next);
      abandonCreation();
      generation += 1;
      const owner = generation;
      state.phase = { kind: 'idle' };
      await stopRun(PRESSED.has(command.kind));
      return owner === generation && account === deps.subject() && deps.enabled() ? snapshot() : githubOff();
    }
    if (state.phase.kind === 'cloning') return snapshot();
    if (command.kind === 'list') {
      /* What the dead end learned about the chosen repository outlives the choice: its row says so. */
      const settled = state.phase.kind === 'loading' ? state.phase.previous : state.phase;
      const selection = 'selection' in settled ? settled.selection : undefined;
      if (selection?.existingPath !== undefined) {
        const known = { ...selection.repository, onThisComputer: true };
        context = { ...context, repositories: context.repositories.map((repo) => repo.id === known.id ? known : repo) };
      }
      state.phase = { kind: 'idle' };
      return snapshot();
    }
    if (command.kind === 'open') {
      const repository = context.repositories.find((repo) => repo.id === command.repositoryId);
      if (repository === undefined) return snapshot();
      const previous = state.phase;
      const ownsOpen = (): boolean => active() && state.phase === previous;
      const selection: Selection = { repository, branches: repository.defaultBranch === null ? [] : [repository.defaultBranch] };
      try {
        const existingPath = deps.existing(repository);
        if (!ownsOpen()) return active() ? snapshot() : githubOff();
        const refreshed = { ...repository, onThisComputer: existingPath !== undefined };
        context = { ...context, repositories: context.repositories.map((repo) => repo.id === refreshed.id ? refreshed : repo) };
        state.phase = { kind: 'ready', selection: { ...selection, repository: refreshed, existingPath } };
      } catch {
        if (ownsOpen()) state.phase = { kind: 'failed', selection, failure: 'existing' };
      }
      return active() ? snapshot() : githubOff();
    }
    if (state.phase.kind === 'loading' && command.kind !== 'select') return snapshot();
    const backend = deps.backend();
    if (backend === undefined) {
      context = { ...context, connection: { status: 'unavailable', reason: 'not_configured' }, repositories: [] };
      state.phase = { kind: 'idle' };
      return snapshot();
    }
    if (command.kind === 'select' && !context.repositories.some((repo) => repo.id === command.repositoryId)) return snapshot();
    const loading: Extract<ImportPhase, { kind: 'loading' }> = { kind: 'loading', previous: state.phase.kind === 'loading' ? state.phase.previous : state.phase };
    state.phase = loading;
    const ownsLoading = (): boolean => active() && state.phase === loading;
    try {
      if (command.kind === 'access') {
        await deps.open('https://github.com/settings/connections/applications');
      } else if (command.kind === 'start') {
        finish('retry');
        attempt = { kind: 'active', entryPoint: command.entryPoint, outcome: 'no_connection' };
        context = { ...context, repositories: [] };
        loading.previous = { kind: 'idle' };
        const result = await backend.start();
        if (!ownsLoading()) return active() ? snapshot() : githubOff();
        if (result.status === 'connecting') {
          const url = new URL(result.url);
          if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid connection URL');
          context = { ...context, connection: { status: 'connecting' } };
          await deps.open(url.toString());
        } else context = { ...context, connection: result };
      } else if (command.kind === 'repositories') {
        const repositories: GithubRepository[] = [];
        const pages = new Set<number>();
        let page: number | null = 1;
        while (page !== null) {
          if (pages.has(page) || pages.size >= 100) throw new Error('Invalid pagination');
          pages.add(page);
          const result = await backend.repositories(page);
          if (!ownsLoading()) return active() ? snapshot() : githubOff();
          if (result.status !== 'connected') {
            context = { ...context, connection: result, repositories: [] };
            state.phase = { kind: 'idle' };
            return snapshot();
          }
          for (const listing of result.repositories) {
            const repo = listedRepository(listing);
            if (repo !== undefined) repositories.push({ ...repo, onThisComputer: deps.existing(repo) !== undefined });
          }
          page = result.nextPage;
        }
        context = { ...context, repositories };
        const previous = loading.previous;
        const selection = 'selection' in previous ? previous.selection : undefined;
        const repository = repositories.find((candidate) => candidate.id === selection?.repository.id && candidate.fullName === selection.repository.fullName);
        state.phase = previous.kind !== 'idle' && selection !== undefined && repository !== undefined
          ? { ...previous, selection: { ...selection, repository } }
          : { kind: 'idle' };
      } else if (command.kind === 'select') {
        const repo = context.repositories.find((candidate) => candidate.id === command.repositoryId);
        if (repo === undefined) { state.phase = loading.previous; return snapshot(); }
        const existingPath = deps.existing(repo);
        const selection: Selection = { repository: repo, branches: repo.defaultBranch === null ? [] : [repo.defaultBranch], existingPath };
        loading.previous = { kind: 'ready', selection };
        const parent = context.destination ?? await deps.parent('onlook');
        if (!ownsLoading()) return active() ? snapshot() : githubOff();
        context = { ...context, destination: parent, destinationChoice: context.destinationChoice ?? 'onlook' };
        state.phase = { kind: 'ready', selection };
      } else if (command.kind === 'branches') {
        const previous = loading.previous;
        /* Only a settled choice can grow a branch list: a finished clone keeps its own result. */
        const selection = previous.kind === 'ready' || previous.kind === 'failed' ? previous.selection : undefined;
        if (selection === undefined || selection.repository.id !== command.repositoryId) { state.phase = previous; return snapshot(); }
        const credential = await backend.credential(selection.repository.fullName, 'clone');
        if (!ownsLoading()) return active() ? snapshot() : githubOff();
        if (credential.status !== 'ready') {
          logger.warn('branch credential unavailable', { status: credential.status });
          state.phase = { kind: 'failed', selection, ...credentialFailure(credential) };
          return snapshot();
        }
        if (!validCredential(credential, selection.repository.fullName)) throw new Error('Invalid credential');
        const branches = await (deps.branches ?? listRemoteBranches)(credential);
        if (!ownsLoading()) return active() ? snapshot() : githubOff();
        state.phase = branches.length === 0 ? { kind: 'failed', failure: 'empty', selection } : { kind: 'ready', selection: { ...selection, branches } };
      } else if (command.kind === 'destination') {
        const destination = await deps.parent(command.destination);
        if (ownsLoading() && destination !== undefined) context = { ...context, destination, destinationChoice: command.destination };
      } else if (command.kind === 'clone') {
        const previous = loading.previous;
        const selection = previous.kind === 'ready' || previous.kind === 'failed' ? previous.selection : undefined;
        const listed = selection !== undefined && (command.branch === (selection.repository.defaultBranch ?? '') || selection.branches.includes(command.branch));
        if (selection === undefined || command.repositoryId !== selection.repository.id || !listed) {
          state.phase = previous;
          return snapshot();
        }
        /* A clone pressed while the run before it is still finishing waits for it rather than vanishing (ONL-3389). */
        if (run !== undefined) {
          logger.info('clone waits for the run before it', { run: run.id });
          await stopRun(PRESSED.has(command.kind));
          if (!ownsLoading()) return active() ? snapshot() : githubOff();
        }
        const repo = selection.repository;
        const existingPath = deps.existing(repo);
        if (existingPath !== undefined) { state.phase = { kind: 'ready', selection: { ...selection, existingPath } }; return snapshot(); }
        const destination = context.destination ?? await deps.parent('onlook');
        if (!ownsLoading()) return active() ? snapshot() : githubOff();
        if (destination === undefined) { state.phase = { kind: 'failed', selection, failure: 'destination' }; return snapshot(); }
        context = { ...context, destination, destinationChoice: context.destinationChoice ?? 'onlook' };
        if (!creationActive && command.entryPoint !== 'settings') {
          creationActive = true;
          deps.creationEvent?.('started');
        }
        finish('clone');
        deps.cloneEvent('started', command.entryPoint);
        runs += 1;
        const id = runs;
        const signedInAs = account;
        const fate: CloneFate = { answered: false };
        const controller = new AbortController();
        const signal = controller.signal;
        const cloning: Extract<ImportPhase, { kind: 'cloning' }> = { kind: 'cloning', selection, destination, progress: 0, startedAt: now() };
        state.phase = cloning;
        const ownsClone = (): boolean => active() && state.phase === cloning;
        const running = (async () => {
          let outcome: GithubCloneFailure | 'done' = 'access';
          let recovery: GithubRecovery | undefined;
          try {
            const credential = await backend.credential(repo.fullName, 'clone');
            if (!ownsClone() || signal.aborted) outcome = 'cancelled';
            else if (credential.status !== 'ready') {
              logger.warn('clone credential unavailable', { status: credential.status });
              const refused = credentialFailure(credential);
              outcome = refused.failure;
              recovery = refused.recovery;
            } else {
              const result = await (deps.clone ?? cloneRepository)({ credential, repository: repo.fullName, branch: command.branch, parent: cloning.destination, signal,
                progress: (progress) => { if (ownsClone()) cloning.progress = Math.max(cloning.progress, progress); },
              });
              outcome = result.ok ? 'done' : result.failure;
              if (!result.ok && result.failure === 'access') recovery = result.recovery ?? 'access';
              if (result.ok && ownsClone()) {
                deps.cloned(result.sourcePath);
                creationActive = false;
                state.phase = { kind: 'done', selection, sourcePath: result.sourcePath, progress: cloning.progress };
              }
            }
          } catch { outcome = signal.aborted ? 'cancelled' : 'network'; }
          const replaced = supersededBy(signedInAs, fate);
          const reported: CloneOutcome = replaced === undefined ? outcome : 'superseded';
          const owedTo = replaced === 'account' ? owedAccount(fate) : undefined;
          if (replaced !== undefined) {
            logger.info('clone replaced', { run: id, reason: replaced });
            if (owedTo !== undefined) {
              state.owed = { account: owedTo, notice: 'account-changed' };
              /* The press that is waiting answers this run itself; nothing else is left to carry the line, so it is pushed. */
              if (!fate.answered) deps.publishNotice?.(state.owed.notice);
            }
          } else if (reported === 'cancelled') logger.info('clone cancelled', { run: id });
          else if (reported !== 'done') logger.warn('clone failed', { run: id, failure: reported, recovery: recovery ?? 'none' });
          if (ownsClone() && outcome !== 'done') state.phase = { kind: 'failed', selection, failure: outcome, recovery };
          deps.cloneEvent(reported, command.entryPoint, replaced);
        })();
        const current: CloneRun = { id, controller, fate, running };
        run = current;
        void running.finally(() => { if (run === current) run = undefined; });
      }
    } catch {
      logger.warn('import command failed', { command: command.kind });
      if (ownsLoading()) {
        const previous = loading.previous;
        state.phase = { kind: 'failed', failure: 'network', selection: 'selection' in previous ? previous.selection : undefined };
        context = { ...context, connection: context.connection.status === 'connecting' ? { status: 'unavailable', reason: 'provider_unavailable' } : context.connection };
      }
    } finally {
      if (state.phase === loading) state.phase = loading.previous;
    }
    return active() ? snapshot() : githubOff();
  }

  /** The notice stands through everything Studio does to prime the picker; the first thing the person presses answers it. */
  async function command(next: GithubImportCommand): Promise<GithubImportState> {
    if (!PRESSED.has(next.kind)) return handle(next);
    const pressedAs = account;
    state.owed = undefined;
    const answer = await handle(next);
    /* A run that stopped while the press waited for it is answered by that press too, unless the account that pressed has since been replaced. */
    if (state.owed === undefined || account !== pressedAs) return answer;
    state.owed = undefined;
    return { ...answer, notice: undefined };
  }
  return { command, accountChanged, dispose() { finish('dismiss'); reset('closed'); } };
}
