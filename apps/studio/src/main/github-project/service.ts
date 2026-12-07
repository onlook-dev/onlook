import { randomUUID } from 'node:crypto';
import type { GithubProjectCode, GithubProjectCommand, GithubProjectResult } from '@studio/events';
import type { GithubBackend, GithubPullRequestResult } from '../github-import/backend.js';
import { accessFromPermission } from '../git-status/github/gh-reader.js';
import { validCredential } from '../github-import/git.js';
import { projectKey, type ProjectKey } from '../project/key.js';
import { projectMap } from '../project/state.js';
import { git } from '../workspace/git.js';
import { githubProjectFacts, validGithubBranch, type GithubProjectFacts } from './facts.js';
import { githubProjectCreated, githubProjectResult } from './messages.js';
import { githubTransport } from './transport.js';

type Step = 'checking' | 'credential' | 'pushing' | 'fetching' | 'creating' | 'applying';
type RunState = { phase: 'ready' | 'settled' | 'cancelled' | 'uncertain' } | { phase: Step; completion: Promise<void> };
interface Run { id: string; key: ProjectKey; subject: string; controller: AbortController; state: RunState }

export interface GithubProjectDeps {
  enabled(): boolean;
  subject(): string | undefined;
  backend(): GithubBackend | undefined;
  project(cwd: string): { baseBranch: string } | undefined;
  facts?: typeof githubProjectFacts;
  transport?: typeof githubTransport;
  local?: typeof git;
  deadlineMs?: number;
}

const SIGN_IN_REASONS = ['disconnected', 'revoked', 'expired', 'missing_scopes'] as const;
const UNAVAILABLE_REASONS = ['not_configured', 'provider_unavailable', 'rate_limited', 'token_lifetime', 'git_unavailable'] as const;
const REFUSALS = ['no_changes', 'push_refused', 'sso_required', 'approval_required', 'not_found', 'invalid_request'] as const;

function refusal(value: unknown): Exclude<GithubProjectCode, 'created'> {
  if (value === null || typeof value !== 'object') return 'provider_unavailable';
  const record = value as { status?: unknown; reason?: unknown };
  if (REFUSALS.includes(record.status as typeof REFUSALS[number])) return record.status as typeof REFUSALS[number];
  if (record.status === 'disconnected') return 'disconnected';
  if (record.status === 'forbidden') return 'forbidden';
  if ((record.status === 'sign_in_needed' || record.status === 'reconnect') && SIGN_IN_REASONS.includes(record.reason as typeof SIGN_IN_REASONS[number])) return record.reason as typeof SIGN_IN_REASONS[number];
  if (record.status === 'unavailable' && UNAVAILABLE_REASONS.includes(record.reason as typeof UNAVAILABLE_REASONS[number])) return record.reason as typeof UNAVAILABLE_REASONS[number];
  return 'provider_unavailable';
}

export function validGithubProjectCommand(value: unknown): value is GithubProjectCommand {
  if (value === null || typeof value !== 'object') return false;
  const command = value as Record<string, unknown>;
  if (command['kind'] === 'push') return Object.keys(command).every((key) => key === 'kind');
  if (command['kind'] === 'pull' || command['kind'] === 'fetch') {
    return Object.keys(command).every((key) => key === 'kind' || key === 'branch')
      && (command['branch'] === undefined || validGithubBranch(command['branch']));
  }
  if (command['kind'] !== 'create-pr' || !Object.keys(command).every((key) => ['kind', 'title', 'body'].includes(key))) return false;
  return (command['title'] === undefined || (typeof command['title'] === 'string' && command['title'].trim().length > 0 && command['title'].length <= 256 && !/[\r\n\0]/.test(command['title'])))
    && (command['body'] === undefined || (typeof command['body'] === 'string' && command['body'].length <= 65_536 && !command['body'].includes('\0')));
}

function matches(before: GithubProjectFacts, after: GithubProjectFacts | undefined): boolean {
  return after !== undefined && before.repository === after.repository && before.branch === after.branch
    && before.oid === after.oid && before.remote === after.remote && before.base === after.base
    && before.objectDirectory === after.objectDirectory;
}

function pullRequest(value: unknown, repository: string): { number: number; url: string } | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const row = value as { number?: unknown; url?: unknown };
  if (!Number.isSafeInteger(row.number) || Number(row.number) <= 0 || typeof row.url !== 'string'
    || row.url.toLowerCase() !== `https://github.com/${repository}/pull/${String(row.number)}`.toLowerCase()) return undefined;
  return { number: Number(row.number), url: row.url };
}

export function createGithubProjectService(deps: GithubProjectDeps) {
  const facts = deps.facts ?? githubProjectFacts;
  const transport = deps.transport ?? githubTransport;
  const local = deps.local ?? git;
  const runs = projectMap<Run>('github-project.operations');
  const lifetimes = projectMap<Run>('github-project.lifetimes', { closes: true, dispose: (run) => stop(run, 'cancelled') });

  function forget(run: Run): void {
    if (runs.get(run.key) === run) runs.delete(run.key);
    if (lifetimes.get(run.key) === run) lifetimes.delete(run.key);
  }

  function stop(run: Run, phase: 'cancelled' | 'uncertain'): void {
    if (run.state.phase === 'settled' || run.state.phase === 'cancelled' || run.state.phase === 'uncertain') return;
    const previous = run.state;
    run.state = { phase };
    run.controller.abort();
    if ('completion' in previous) void previous.completion.then(() => forget(run));
    else forget(run);
  }

  function owns(key: ProjectKey, run: Run): boolean {
    if (runs.get(key) !== run || run.controller.signal.aborted) return false;
    if (!deps.enabled() || deps.subject() !== run.subject || deps.project(key) === undefined) {
      stop(run, 'cancelled');
      return false;
    }
    return true;
  }

  async function waitFor<Result>(key: ProjectKey, run: Run, phase: Step, work: () => Promise<Result>): Promise<Result> {
    if (!owns(key, run)) throw new Error('cancelled');
    const task = Promise.resolve().then(() => {
      if (!owns(key, run)) throw new Error('cancelled');
      return work();
    });
    run.state = { phase, completion: task.then(() => {}, () => {}) };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    const interrupted = new Promise<never>((_resolve, reject) => {
      abort = () => reject(new Error('cancelled'));
      run.controller.signal.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => stop(run, 'uncertain'), deps.deadlineMs ?? 65_000);
    });
    try {
      const answer = await Promise.race([task, interrupted]);
      if (!owns(key, run)) throw new Error('cancelled');
      run.state = { phase: 'ready' };
      return answer;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (abort !== undefined) run.controller.signal.removeEventListener('abort', abort);
    }
  }

  async function execute(key: ProjectKey, run: Run, command: GithubProjectCommand, backend: GithubBackend): Promise<GithubProjectResult> {
    if (command.kind === 'create-pr' && (backend.createPullRequest === undefined || backend.pullRequests === undefined)) return githubProjectResult('not_offered');
    if (backend.repositoryAccess === undefined) return githubProjectResult('not_offered');
    const project = deps.project(key);
    if (project === undefined) return githubProjectResult('cancelled');
    const before = await waitFor(key, run, 'checking', () => facts(key, project.baseBranch));
    if (before === undefined) return githubProjectResult('invalid_request');
    const branch = command.kind === 'pull' || command.kind === 'fetch' ? command.branch ?? before.branch : before.branch;
    if (!validGithubBranch(branch)) return githubProjectResult('invalid_request');
    if (command.kind === 'create-pr' && before.branch === before.base) return githubProjectResult('no_changes');
    if ((command.kind === 'create-pr' || command.kind === 'pull') && before.dirty) return githubProjectResult('dirty');
    const title = command.kind === 'create-pr' ? command.title ?? before.title : undefined;
    if (command.kind === 'create-pr' && !validGithubProjectCommand({ ...command, title })) return githubProjectResult('invalid_request');
    const access = await waitFor(key, run, 'checking', () => backend.repositoryAccess!(before.repository));
    if (access.status !== 'connected') return githubProjectResult(refusal(access));
    if (access.repository.fullName.toLowerCase() !== before.repository.toLowerCase()) return githubProjectResult('provider_unavailable');
    if (!['ADMIN', 'MAINTAIN', 'WRITE', 'TRIAGE', 'READ'].includes(access.repository.permission)) return githubProjectResult('provider_unavailable');
    const pushing = command.kind === 'push' || command.kind === 'create-pr';
    if (pushing && accessFromPermission(access.repository.permission) !== 'granted') return githubProjectResult('read_only');
    const credential = await waitFor(key, run, 'credential', () => backend.credential(before.repository, pushing ? 'push' : 'clone'));
    if (credential.status !== 'ready') return githubProjectResult(refusal(credential));
    if (!validCredential(credential, before.repository)) return githubProjectResult('provider_unavailable');
    const ready = await waitFor(key, run, 'checking', () => facts(key, project.baseBranch));
    if (!matches(before, ready)) return githubProjectResult('changed');
    if ((command.kind === 'create-pr' || command.kind === 'pull') && ready?.dirty) return githubProjectResult('dirty');
    let negotiationOid: string | undefined;
    if (!pushing) {
      const known = await waitFor(key, run, 'checking', () => local(key, ['rev-parse', '--verify', '--end-of-options', `refs/remotes/${before.remote}/${branch}^{commit}`]));
      if (known.ok && /^[0-9a-f]{40,64}$/.test(known.out)) negotiationOid = known.out;
      const fetching = await waitFor(key, run, 'checking', () => facts(key, project.baseBranch));
      if (!matches(before, fetching)) return githubProjectResult('changed');
      if (command.kind === 'pull' && fetching?.dirty) return githubProjectResult('dirty');
    }
    const transferred = await waitFor(key, run, pushing ? 'pushing' : 'fetching', () => transport(credential, {
      operation: pushing ? 'push' : 'fetch', branch, oid: before.oid, objectDirectory: before.objectDirectory,
      ...(negotiationOid === undefined ? {} : { negotiationOid }),
    }, run.controller.signal));
    if (!transferred.ok) return githubProjectResult(pushing ? 'push_refused' : 'pull_refused');
    const after = await waitFor(key, run, 'checking', () => facts(key, project.baseBranch));
    if (!matches(before, after)) return githubProjectResult('changed');
    if (command.kind === 'pull' && after?.dirty) return githubProjectResult('dirty');
    if (!pushing) {
      if (!/^[0-9a-f]{40,64}$/.test(transferred.out)) return githubProjectResult('provider_unavailable');
      const updated = await waitFor(key, run, 'applying', () => local(key, ['update-ref', `refs/remotes/${before.remote}/${branch}`, transferred.out]));
      if (!updated.ok) return githubProjectResult('pull_refused');
      if (command.kind === 'fetch') return githubProjectResult('fetched');
      const applying = await waitFor(key, run, 'checking', () => facts(key, project.baseBranch));
      if (!matches(before, applying)) return githubProjectResult('changed');
      if (applying?.dirty) return githubProjectResult('dirty');
      const merged = await waitFor(key, run, 'applying', () => local(key, ['merge', '--ff-only', transferred.out]));
      return githubProjectResult(merged.ok ? 'pulled' : 'pull_refused');
    }
    const updated = await waitFor(key, run, 'applying', () => local(key, ['update-ref', `refs/remotes/${before.remote}/${before.branch}`, before.oid]));
    if (!updated.ok) return githubProjectResult('push_refused');
    if (command.kind === 'push') return githubProjectResult('pushed');
    if (after?.dirty) return githubProjectResult('dirty');
    const listed = await waitFor(key, run, 'checking', () => backend.pullRequests!(before.repository, before.branch));
    if (listed.status !== 'connected') return githubProjectResult(refusal(listed));
    const listingFacts = await waitFor(key, run, 'checking', () => facts(key, project.baseBranch));
    if (!matches(before, listingFacts)) return githubProjectResult('changed');
    if (listingFacts?.dirty) return githubProjectResult('dirty');
    if (!Array.isArray(listed.pullRequests)) return githubProjectResult('provider_unavailable');
    for (const row of listed.pullRequests) {
      const existing = pullRequest(row, before.repository);
      if (existing === undefined) return githubProjectResult('provider_unavailable');
      if (row.state === 'OPEN') return githubProjectCreated(existing.number, existing.url);
    }
    const result: GithubPullRequestResult = await waitFor(key, run, 'creating', () => backend.createPullRequest!({
      repository: before.repository, base: before.base, head: before.branch, title: title!,
      ...(command.body === undefined ? {} : { body: command.body }),
    }));
    if (result.status !== 'created') return githubProjectResult(refusal(result));
    const creationFacts = await waitFor(key, run, 'checking', () => facts(key, project.baseBranch));
    if (!matches(before, creationFacts)) return githubProjectResult('changed');
    if (creationFacts?.dirty) return githubProjectResult('dirty');
    const created = pullRequest(result, before.repository);
    return created === undefined ? githubProjectResult('provider_unavailable') : githubProjectCreated(created.number, created.url);
  }

  return {
    async run(cwd: string, command: unknown, signal?: AbortSignal, requestId: string = randomUUID()): Promise<GithubProjectResult> {
      if (!validGithubProjectCommand(command)) return githubProjectResult('invalid_request');
      if (!deps.enabled()) return githubProjectResult('not_offered');
      const key = projectKey(cwd);
      if (deps.project(key) === undefined) return githubProjectResult('invalid_request');
      if (runs.has(key)) return githubProjectResult('busy');
      const subject = deps.subject();
      if (subject === undefined) return githubProjectResult('disconnected');
      const backend = deps.backend();
      if (backend === undefined) return githubProjectResult('not_configured');
      const run: Run = { id: requestId, key, subject, controller: new AbortController(), state: { phase: 'ready' } };
      runs.set(key, run);
      lifetimes.set(key, run);
      const cancel = (): void => stop(run, 'cancelled');
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();
      try {
        if (!owns(key, run)) return githubProjectResult('cancelled');
        return await execute(key, run, command, backend);
      } catch {
        return githubProjectResult(run.state.phase === 'cancelled' ? 'cancelled' : 'provider_unavailable');
      } finally {
        signal?.removeEventListener('abort', cancel);
        if (run.state.phase !== 'cancelled' && run.state.phase !== 'uncertain') {
          run.state = { phase: 'settled' };
          forget(run);
        }
      }
    },
    cancel(cwd: string, requestId: string): void { const run = runs.get(projectKey(cwd)); if (run?.id === requestId) stop(run, 'cancelled'); },
    cancelAll(): void { for (const run of runs.values()) stop(run, 'cancelled'); },
  };
}
