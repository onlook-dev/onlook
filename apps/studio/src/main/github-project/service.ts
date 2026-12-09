import { randomUUID } from 'node:crypto';
import { validGithubBranch, validGithubProjectCommand, type GithubProjectCode, type GithubProjectCommand, type GithubProjectResult } from '@studio/events';
import type { GithubBackend, GithubPermission, GithubPullRequestResult, GithubReadFailure } from '../github-import/backend.js';
import { measuredPullRequest, safely } from '../git-status/github/account-reader.js';
import { accessFromPermission } from '../git-status/github/gh-reader.js';
import { validCredential } from '../github-import/git.js';
import { projectKey, type ProjectKey } from '../project/key.js';
import { projectMap } from '../project/state.js';
import { git, readCommit, updateRef } from '../workspace/git.js';
import { githubProjectFacts, type GithubProjectFacts } from './facts.js';
import { githubProjectCreated, githubProjectResult } from './messages.js';
import { githubTransport } from './transport.js';

export { validGithubProjectCommand } from '@studio/events';

const TRANSITIONS = {
  checking: { transfer: 'transferring', cancel: 'cancelling', finish: 'settled', timeout: 'uncertain' },
  transferring: { apply: 'applying', cancel: 'cancelling', finish: 'settled', timeout: 'uncertain' },
  applying: { apply: 'applying', create: 'creating', cancel: 'cancelling', finish: 'settled', timeout: 'uncertain' },
  creating: { cancel: 'cancelling', finish: 'settled', timeout: 'uncertain' },
  cancelling: { cancel: 'cancelling', finish: 'cancelled', timeout: 'uncertain' },
  settled: {}, cancelled: {}, uncertain: {},
} as const;
type Phase = keyof typeof TRANSITIONS;
type Event = 'transfer' | 'apply' | 'create' | 'cancel' | 'finish' | 'timeout';
interface Run { id: string; key: ProjectKey; subject: string; controller: AbortController; phase: Phase; onCreating?: () => void }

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

function refusal(value: GithubReadFailure | Exclude<GithubPullRequestResult, { status: 'created' }>): Exclude<GithubProjectCode, 'created'> {
  switch (value.status) {
    case 'reconnect': case 'sign_in_needed': case 'unavailable': return value.reason;
    case 'disconnected': case 'forbidden': case 'not_found': case 'invalid_request':
    case 'no_changes': case 'push_refused': case 'sso_required': case 'approval_required': return value.status;
    default: return unexpected(value);
  }
}

function unexpected(_value: never): 'provider_unavailable' { return 'provider_unavailable'; }

function permission(value: GithubPermission): ReturnType<typeof accessFromPermission> | undefined {
  switch (value) {
    case 'ADMIN': case 'MAINTAIN': case 'WRITE': case 'TRIAGE': case 'READ': return accessFromPermission(value);
    default: { unexpected(value); return undefined; }
  }
}

class Refused extends Error {
  constructor(readonly code: Exclude<GithubProjectCode, 'created'>) { super(code); }
}

export function createGithubProjectService(deps: GithubProjectDeps) {
  const facts = deps.facts ?? githubProjectFacts;
  const transport = deps.transport ?? githubTransport;
  const local = deps.local ?? git;
  const runs = projectMap<Run>('github-project.operations', { closes: true, dispose: (run) => transition(run, 'cancel') });

  function transition(run: Run, event: Event): void {
    const table: Partial<Record<Event, Phase>> = TRANSITIONS[run.phase];
    const next = table[event];
    if (next === undefined) {
      if (run.phase === 'settled' || run.phase === 'cancelled' || run.phase === 'uncertain') return;
      throw new Error('Invalid Git operation transition');
    }
    run.phase = next;
    if (next === 'creating') run.onCreating?.();
    if (next === 'cancelling') { runs.set(run.key, run); run.controller.abort(); }
    if (next === 'settled' || next === 'cancelled' || next === 'uncertain') {
      if (runs.get(run.key) === run) runs.delete(run.key);
      run.controller.abort();
    }
  }

  function current(run: Run): void {
    if (run.phase === 'cancelling' || run.phase === 'cancelled' || run.phase === 'uncertain' || run.phase === 'settled') throw new Refused('cancelled');
    if (!deps.enabled() || deps.subject() !== run.subject || deps.project(run.key) === undefined) {
      transition(run, 'cancel');
      throw new Refused('cancelled');
    }
  }

  async function execute(run: Run, command: GithubProjectCommand, backend: GithubBackend): Promise<GithubProjectResult> {
    const read = async <Result>(work: () => Promise<Result>): Promise<Result> => {
      current(run);
      const answer = await work();
      current(run);
      return answer;
    };
    if (command.kind === 'create-pr' && (backend.createPullRequest === undefined || backend.pullRequests === undefined)) return githubProjectResult('not_offered');
    if (backend.repositoryAccess === undefined) return githubProjectResult('not_offered');
    const project = deps.project(run.key);
    if (project === undefined) throw new Refused('cancelled');
    const before = await read(() => facts(run.key, project.baseBranch));
    if (before === undefined) return githubProjectResult('invalid_request');
    const clean = command.kind === 'create-pr' || command.kind === 'pull';
    const unchanged = async (expected: GithubProjectFacts, options: { clean: boolean }): Promise<void> => {
      const after = await read(() => facts(run.key, deps.project(run.key)!.baseBranch));
      if (after === undefined || expected.repository !== after.repository || expected.branch !== after.branch
        || expected.oid !== after.oid || expected.remote !== after.remote || expected.base !== after.base
        || expected.objectDirectory !== after.objectDirectory) throw new Refused('changed');
      if (options.clean && after.dirty) throw new Refused('dirty');
    };
    const effect = async <Result>(event: 'transfer' | 'apply' | 'create', work: () => Promise<Result>): Promise<Result> => {
      await unchanged(before, { clean });
      current(run);
      transition(run, event);
      return read(work);
    };
    const branch = command.kind === 'pull' || command.kind === 'fetch' ? command.branch ?? before.branch : before.branch;
    if (!validGithubBranch(branch)) return githubProjectResult('invalid_request');
    if (command.kind === 'create-pr' && before.branch === before.base) return githubProjectResult('no_changes');
    if (clean && before.dirty) return githubProjectResult('dirty');
    const title = command.kind === 'create-pr' ? command.title ?? before.title : undefined;
    if (command.kind === 'create-pr' && !validGithubProjectCommand({ ...command, title })) return githubProjectResult('invalid_request');
    const access = await read(() => backend.repositoryAccess!(before.repository));
    if (access.status !== 'connected') return githubProjectResult(refusal(access));
    if (access.repository.fullName.toLowerCase() !== before.repository.toLowerCase()) return githubProjectResult('provider_unavailable');
    const allowed = permission(access.repository.permission);
    if (allowed === undefined) return githubProjectResult('provider_unavailable');
    const pushing = command.kind === 'push' || command.kind === 'create-pr';
    if (pushing && allowed !== 'granted') return githubProjectResult('read_only');
    const credential = await read(() => backend.credential(before.repository, pushing ? 'push' : 'clone'));
    if (credential.status !== 'ready') return githubProjectResult(refusal(credential));
    if (!validCredential(credential, before.repository)) return githubProjectResult('provider_unavailable');
    const trackingRef = `refs/remotes/${before.remote}/${branch}`;
    const known = await read(() => readCommit(run.key, trackingRef, local));
    const trackingOid = known.kind === 'read' && /^[0-9a-f]{40,64}$/.test(known.commit) ? known.commit : undefined;
    const expected = trackingOid ?? '0'.repeat(before.oid.length);
    const transferred = await effect('transfer', () => transport(credential, {
      operation: pushing ? 'push' : 'fetch', branch, oid: before.oid, objectDirectory: before.objectDirectory,
      ...(!pushing && trackingOid !== undefined ? { negotiationOid: trackingOid } : {}),
    }, run.controller.signal));
    if (!transferred.ok) return githubProjectResult(pushing ? 'push_refused' : 'pull_refused');
    if (!pushing && !/^[0-9a-f]{40,64}$/.test(transferred.out)) return githubProjectResult('provider_unavailable');
    const updated = await effect('apply', () => updateRef(run.key, trackingRef, pushing ? before.oid : transferred.out, expected, local));
    if (updated === 'changed') return githubProjectResult('changed');
    if (updated === 'failed') return githubProjectResult(pushing ? 'push_refused' : 'pull_refused');
    if (command.kind === 'push' || command.kind === 'fetch') return githubProjectResult(pushing ? 'pushed' : 'fetched');
    if (command.kind === 'pull') {
      const merged = await effect('apply', () => local(run.key, ['merge', '--ff-only', transferred.out]));
      return githubProjectResult(merged.ok ? 'pulled' : 'pull_refused');
    }
    if (command.kind !== 'create-pr') return githubProjectResult('invalid_request');
    const listed = await read(() => backend.pullRequests!(before.repository, before.branch));
    if (listed.status !== 'connected') return githubProjectResult(refusal(listed));
    for (const row of listed.pullRequests) {
      const existing = measuredPullRequest(row, before.repository);
      if (existing === undefined) return githubProjectResult('provider_unavailable');
      if (existing.state === 'OPEN') {
        await unchanged(before, { clean });
        return githubProjectCreated(existing.number, existing.url);
      }
    }
    const result = await effect('create', () => backend.createPullRequest!({
      repository: before.repository, base: before.base, head: before.branch, title: title!,
      ...(command.body === undefined ? {} : { body: command.body }),
    }));
    if (result.status !== 'created') return githubProjectResult(refusal(result));
    await unchanged(before, { clean });
    const created = measuredPullRequest(result, before.repository, true);
    return created === undefined ? githubProjectResult('provider_unavailable') : githubProjectCreated(created.number, created.url);
  }

  return {
    async run(cwd: string, command: unknown, signal?: AbortSignal, requestId: string = randomUUID(), onCreating?: () => void): Promise<GithubProjectResult> {
      if (!validGithubProjectCommand(command)) return githubProjectResult('invalid_request');
      if (!deps.enabled()) return githubProjectResult('not_offered');
      const key = projectKey(cwd);
      if (deps.project(key) === undefined) return githubProjectResult('invalid_request');
      if (runs.has(key)) return githubProjectResult('busy');
      const subject = deps.subject();
      if (subject === undefined) return githubProjectResult('disconnected');
      const backend = deps.backend();
      if (backend === undefined) return githubProjectResult('not_configured');
      const run: Run = { id: requestId, key, subject, controller: new AbortController(), phase: 'checking', ...(onCreating === undefined ? {} : { onCreating }) };
      runs.set(key, run);
      const cancel = (): void => transition(run, 'cancel');
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();
      const cancelled = new Promise<GithubProjectResult>((resolve) => {
        const report = (): void => { if (run.phase === 'cancelling' || run.phase === 'cancelled') resolve(githubProjectResult('cancelled')); };
        run.controller.signal.addEventListener('abort', report, { once: true });
        if (run.phase === 'cancelling') report();
      });
      const completion = safely(async () => {
        try { return { status: 'completed' as const, result: await execute(run, command, backend) }; }
        catch (error) { return { status: 'completed' as const, result: githubProjectResult(error instanceof Refused ? error.code : 'provider_unavailable') }; }
      }, deps.deadlineMs ?? 65_000).then((answer) => {
        const result = answer.status === 'completed' ? answer.result : githubProjectResult('provider_unavailable');
        transition(run, answer.status === 'completed' ? 'finish' : 'timeout');
        signal?.removeEventListener('abort', cancel);
        return result;
      });
      return Promise.race([completion, cancelled]);
    },
    cancel(cwd: string, requestId: string): void { const run = runs.get(projectKey(cwd)); if (run?.id === requestId) transition(run, 'cancel'); },
    cancelAll(): void { for (const run of runs.values()) transition(run, 'cancel'); },
  };
}
