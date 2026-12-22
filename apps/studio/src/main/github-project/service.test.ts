import { expect, jest, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GithubProjectCommand } from '@studio/events';
import type { GithubBackend, GithubPullRequestResult, GithubPullRequests } from '../github-import/backend.js';
import { githubBackendFixture } from '../github-import/backend-fixtures.js';
import { closeProjectState, projectStateHeld } from '../project/state.js';
import { createGithubProjectService, validGithubProjectCommand, type GithubProjectDeps } from './service.js';
import type { GithubProjectFacts } from './facts.js';
import type { githubTransport } from './transport.js';

const cwd = join(tmpdir(), 'github-project-fixture');
const success = { ok: true, out: '', err: '', timedOut: false, missing: false, exitCode: 0 } as const;
const credential = { status: 'ready', remoteUrl: 'https://github.com/example/design.git', username: 'x-access-token', password: 'fixture-password', expiresAt: Date.now() + 300_000 } as const;
const initial: GithubProjectFacts = { repository: 'example/design', remote: 'origin', branch: 'design-update', base: 'main', oid: 'a'.repeat(40), objectDirectory: join(tmpdir(), 'fixture-objects'), title: 'Update the design', dirty: false };

function deferred<Result>() {
  let resolve!: (result: Result) => void;
  const promise = new Promise<Result>((done) => { resolve = done; });
  return { promise, resolve };
}

function setup() {
  const calls: string[] = [];
  let subject = 'fixture-account';
  let current = initial;
  const backend: GithubBackend & { createPullRequest: NonNullable<GithubBackend['createPullRequest']> } = { ...githubBackendFixture(),
    credential: async () => { calls.push('credential'); return credential; },
    createPullRequest: async (input: unknown): Promise<GithubPullRequestResult> => {
      calls.push('create');
      expect(input).toEqual({ repository: 'example/design', base: 'main', head: 'design-update', title: 'Update the design' });
      return { status: 'created', number: 7, url: 'https://github.com/example/design/pull/7' };
    },
  };
  const deps: GithubProjectDeps & { transport: typeof githubTransport } = {
    enabled: () => true,
    subject: () => subject,
    backend: () => backend,
    project: () => ({ baseBranch: 'main' }),
    facts: async () => current,
    transport: async () => { calls.push('push'); return success; },
    local: async (_path, args) => { if (args[0] !== 'rev-parse') calls.push('local'); return success; },
  };
  const service = createGithubProjectService(deps);
  return { service, backend, deps, calls, account: (value: string) => { subject = value; }, facts: (value: GithubProjectFacts) => { current = value; } };
}

test('app-run Create PR pushes successfully before calling optional provider creation', async () => {
  const fixture = setup();
  const stages: string[][] = [];
  const result = await fixture.service.run(cwd, { kind: 'create-pr' }, undefined, undefined, () => stages.push([...fixture.calls]));
  expect(stages).toEqual([['credential', 'push', 'local']]);
  expect(result).toMatchObject({ code: 'created', number: 7, url: 'https://github.com/example/design/pull/7' });
  expect(fixture.calls).toEqual(['credential', 'push', 'local', 'create']);
  expect(JSON.stringify(result)).not.toContain(credential.password);
});

test('app-run push refusal never calls pull request creation or exposes Git output', async () => {
  const fixture = setup();
  fixture.deps.transport = async () => ({ ...success, ok: false, err: credential.password });
  const onCreating = jest.fn();
  const result = await createGithubProjectService(fixture.deps).run(cwd, { kind: 'create-pr' }, undefined, undefined, onCreating);
  expect(onCreating).not.toHaveBeenCalled();
  expect(result.code).toBe('push_refused');
  expect(fixture.calls).toEqual(['credential']);
  expect(JSON.stringify(result)).not.toContain(credential.password);
});

test('a provider that does not offer creation is unavailable before credential acquisition or push', async () => {
  const fixture = setup();
  const { createPullRequest: _unused, ...older } = fixture.backend;
  const service = createGithubProjectService({ ...fixture.deps, backend: () => older });
  expect((await service.run(cwd, { kind: 'create-pr' })).code).toBe('not_offered');
  expect(fixture.calls).toEqual([]);
});

const refusals: GithubPullRequestResult[] = [
  ...(['no_changes', 'push_refused', 'sso_required', 'approval_required', 'not_found', 'invalid_request'] as const).map((status) => ({ status })),
  ...(['disconnected', 'revoked', 'expired', 'missing_scopes'] as const).map((reason) => ({ status: 'sign_in_needed' as const, reason })),
  ...(['not_configured', 'provider_unavailable', 'rate_limited', 'token_lifetime', 'git_unavailable'] as const).map((reason) => ({ status: 'unavailable' as const, reason })),
];
for (const result of refusals) test(`app-level provider refusal ${JSON.stringify(result)} keeps its own message`, async () => {
  const fixture = setup();
  fixture.backend.createPullRequest = async () => result;
  const answer = await fixture.service.run(cwd, { kind: 'create-pr' });
  expect(answer.code).toBe('reason' in result ? result.reason : result.status);
  expect(answer.message.length).toBeGreaterThan(0);
});

test('existing PR reads reconcile an uncertain creation instead of opening another', async () => {
  const fixture = setup();
  fixture.backend.pullRequests = githubBackendFixture('pull-request-open').pullRequests;
  expect((await fixture.service.run(cwd, { kind: 'create-pr' })).code).toBe('created');
  expect(fixture.calls).toEqual(['credential', 'push', 'local']);
});

test('local GitHub folders use repository access rather than import provenance', async () => {
  const fixture = setup();
  expect((await fixture.service.run(cwd, { kind: 'push' })).code).toBe('pushed');
  fixture.backend.repositoryAccess = githubBackendFixture('no-access').repositoryAccess;
  fixture.calls.length = 0;
  expect((await fixture.service.run(cwd, { kind: 'push' })).code).toBe('read_only');
  expect(fixture.calls).toEqual([]);
});

test('credentials are bounded to the repository and never passed to the agent environment', async () => {
  const fixture = setup();
  fixture.backend.credential = async () => ({ ...credential, remoteUrl: 'https://github.com/example/other.git' });
  expect((await fixture.service.run(cwd, { kind: 'push' })).code).toBe('provider_unavailable');
  expect(fixture.calls).toEqual([]);
  expect(Object.values(process.env).some((value) => value?.includes(credential.password))).toBe(false);
});

test('the feature flag, dirty worktree and current branch prevent unintended publication', async () => {
  const fixture = setup();
  expect((await createGithubProjectService({ ...fixture.deps, enabled: () => false }).run(cwd, { kind: 'push' })).code).toBe('not_offered');
  fixture.facts({ ...initial, dirty: true });
  expect((await fixture.service.run(cwd, { kind: 'create-pr' })).code).toBe('dirty');
  fixture.facts({ ...initial, branch: 'main' });
  expect((await fixture.service.run(cwd, { kind: 'create-pr' })).code).toBe('no_changes');
  expect(fixture.calls).toEqual([]);
});

for (const event of ['cancellation', 'publishing timeout']) for (const stage of ['access', 'credential', 'transport', 'update-ref', 'create'] as const) test(`${event} during ${stage} drains the owner and never applies late results`, async () => {
  if (event === 'publishing timeout') jest.useFakeTimers();
  try {
  const fixture = setup();
  const entered = deferred<void>();
  const released = deferred<void>();
  async function pause<Result>(work: () => Promise<Result>): Promise<Result> {
    entered.resolve();
    await released.promise;
    return work();
  }
  if (stage === 'access') {
    const original = fixture.backend.repositoryAccess!;
    fixture.backend.repositoryAccess = (repository) => pause(() => original(repository));
  } else if (stage === 'credential') {
    const original = fixture.backend.credential;
    fixture.backend.credential = (repository, operation) => pause(() => original(repository, operation));
  } else if (stage === 'transport') {
    const original = fixture.deps.transport;
    fixture.deps.transport = (...args) => pause(() => original(...args));
  } else if (stage === 'update-ref') {
    const original = fixture.deps.local!;
    fixture.deps.local = (...args) => args[1][0] === 'update-ref' ? pause(() => original(...args)) : original(...args);
  } else {
    const original = fixture.backend.createPullRequest;
    fixture.backend.createPullRequest = (input) => pause(() => original(input));
  }
  const service = createGithubProjectService(fixture.deps);
  const controller = new AbortController();
  const active = service.run(cwd, { kind: 'create-pr' }, controller.signal);
  await entered.promise;
  if (event === 'cancellation') controller.abort();
  else jest.advanceTimersByTime(65_000);
  expect((await active).code).toBe(event === 'cancellation' ? 'cancelled' : 'provider_unavailable');
  if (event === 'cancellation') expect((await service.run(cwd, { kind: 'push' })).code).toBe('busy');
  else expect(projectStateHeld(cwd)).not.toContain('github-project.operations');
  released.resolve();
  await released.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  const after = fixture.calls.length;
  if (stage !== 'create') expect(fixture.calls).not.toContain('create');
  expect((await service.run(cwd, { kind: 'push' })).code).toBe('pushed');
  expect(fixture.calls.length).toBeGreaterThan(after);
  } finally { jest.useRealTimers(); }
});

test('account replacement, Project closure and changed HEAD suppress stale results', async () => {
  for (const event of ['account', 'close', 'head'] as const) {
    const fixture = setup();
    fixture.deps.transport = async () => {
      if (event === 'account') fixture.account('replacement-account');
      else if (event === 'close') closeProjectState(cwd);
      else fixture.facts({ ...initial, oid: 'b'.repeat(40) });
      return success;
    };
    const result = await createGithubProjectService(fixture.deps).run(cwd, { kind: 'create-pr' });
    expect(result.code).toBe(event === 'head' ? 'changed' : 'cancelled');
    expect(fixture.calls).not.toContain('create');
  }
});

test('closing and reopening a Project cannot overlap a still-running creation', async () => {
  const fixture = setup();
  const entered = deferred<void>();
  const finish = deferred<GithubPullRequestResult>();
  fixture.backend.createPullRequest = async () => { entered.resolve(); return finish.promise; };
  const active = fixture.service.run(cwd, { kind: 'create-pr' });
  await entered.promise;
  closeProjectState(cwd);
  expect((await active).code).toBe('cancelled');
  expect((await fixture.service.run(cwd, { kind: 'create-pr' })).code).toBe('busy');
  finish.resolve({ status: 'created', number: 7, url: 'https://github.com/example/design/pull/7' });
  await finish.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect((await fixture.service.run(cwd, { kind: 'push' })).code).toBe('pushed');
});

test('pull fetches with the connected account then applies only a fast-forward', async () => {
  const fixture = setup();
  const commands: string[][] = [];
  const service = createGithubProjectService({ ...fixture.deps,
    transport: async (_grant, input) => { expect(input.operation).toBe('fetch'); return { ...success, out: 'b'.repeat(40) }; },
    local: async (_path, args) => { commands.push(args); return success; },
  });
  expect((await service.run(cwd, { kind: 'pull', branch: 'main' })).code).toBe('pulled');
  expect(commands).toEqual([
    ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main^{commit}'],
    ['update-ref', 'refs/remotes/origin/main', 'b'.repeat(40), '0'.repeat(40)],
    ['merge', '--ff-only', 'b'.repeat(40)],
  ]);
});

test('creation validates request bounds and never accepts a provider URL outside the selected repository', async () => {
  for (const command of [null, {}, { kind: 'create-pr', title: '' }, { kind: 'create-pr', title: 'a\nb' }, { kind: 'create-pr', title: 'a'.repeat(257) }, { kind: 'create-pr', body: 'a'.repeat(65_537) }, { kind: 'push', repository: 'other/repo' }, { kind: 'pull', branch: '--force' }]) {
    expect(validGithubProjectCommand(command)).toBe(false);
  }
  for (const command of [{ kind: 'push' }, { kind: 'create-pr', title: 'a'.repeat(256), body: 'a'.repeat(65_536) }, { kind: 'pull', branch: 'feature/design' }] satisfies GithubProjectCommand[]) expect(validGithubProjectCommand(command)).toBe(true);
  const fixture = setup();
  fixture.backend.createPullRequest = async () => ({ status: 'created', number: 7, url: 'https://example.test/private' });
  const result = await fixture.service.run(cwd, { kind: 'create-pr' });
  expect(result.code).toBe('provider_unavailable');
  expect(JSON.stringify(result)).not.toContain('example.test');
});

test('pull stops if the checked-out branch changes while updating its tracking ref', async () => {
  const fixture = setup();
  const commands: string[][] = [];
  const service = createGithubProjectService({ ...fixture.deps,
    transport: async () => ({ ...success, out: 'b'.repeat(40) }),
    local: async (_path, args) => {
      commands.push(args);
      if (args[0] === 'update-ref') fixture.facts({ ...initial, branch: 'other-branch' });
      return success;
    },
  });
  expect((await service.run(cwd, { kind: 'pull' })).code).toBe('changed');
  expect(commands).toEqual([
    ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/design-update^{commit}'],
    ['update-ref', 'refs/remotes/origin/design-update', 'b'.repeat(40), '0'.repeat(40)],
  ]);
});

for (const stage of ['new', 'existing', 'creation'] as const) {
  const description = stage === 'creation'
    ? 'successful creation suppresses stale success without retrying'
    : `pull request listing suppresses ${stage} PR success`;
  for (const change of ['branch', 'head', 'repository', 'dirty'] as const) {
    test(`a ${change} change during ${description}`, async () => {
      const fixture = setup();
      const entered = deferred<void>();
      const listing = deferred<GithubPullRequests>();
      const creation = deferred<GithubPullRequestResult>();
      if (stage === 'creation') fixture.backend.createPullRequest = async () => { fixture.calls.push('create'); entered.resolve(); return creation.promise; };
      else fixture.backend.pullRequests = async () => { entered.resolve(); return listing.promise; };
      const active = fixture.service.run(cwd, { kind: 'create-pr' });
      await entered.promise;
      fixture.facts({ ...initial,
        ...(change === 'branch' ? { branch: 'other-branch' } : {}),
        ...(change === 'head' ? { oid: 'b'.repeat(40) } : {}),
        ...(change === 'repository' ? { repository: 'example/other' } : {}),
        ...(change === 'dirty' ? { dirty: true } : {}),
      });
      if (stage === 'creation') creation.resolve({ status: 'created', number: 7, url: 'https://github.com/example/design/pull/7' });
      else {
        const listed = await githubBackendFixture(stage === 'existing' ? 'pull-request-open' : 'connected').pullRequests!('example/design', initial.branch);
        listing.resolve(listed);
      }
      const result = await active;
      expect(result.code).toBe(change === 'dirty' ? 'dirty' : 'changed');
      expect(result).not.toHaveProperty('url');
      expect(fixture.calls).toEqual(['credential', 'push', 'local', ...(stage === 'creation' ? ['create'] : [])]);
    });
  }
}

for (const kind of ['pull', 'push'] as const) {
  for (const stage of ['access', 'credential'] as const) {
    test(`forbidden ${stage} during ${kind} does not invent read-only permission evidence`, async () => {
      const fixture = setup();
      if (stage === 'access') fixture.backend.repositoryAccess = async () => ({ status: 'forbidden' });
      else fixture.backend.credential = async () => ({ status: 'forbidden' });
      const result = await fixture.service.run(cwd, { kind });
      expect(result.code).toBe('forbidden');
      expect(fixture.calls).toEqual([]);
    });
  }
}

for (const permission of ['READ', 'TRIAGE'] as const) {
  test(`explicit ${permission} permission refuses push without requesting credentials`, async () => {
    const fixture = setup();
    fixture.backend.repositoryAccess = async () => ({ status: 'connected', repository: { fullName: initial.repository, permission, parent: null } });
    expect((await fixture.service.run(cwd, { kind: 'push' })).code).toBe('read_only');
    expect(fixture.calls).toEqual([]);
  });
}

for (const kind of ['pull', 'fetch'] as const) {
  test(`${kind} passes only the validated requested tracking tip to isolated transport`, async () => {
    const fixture = setup();
    const known = 'b'.repeat(40);
    const received = 'c'.repeat(40);
    const commands: string[][] = [];
    let transfers = 0;
    const service = createGithubProjectService({ ...fixture.deps,
      local: async (_path, args) => {
        commands.push(args);
        return { ...success, out: args[0] === 'rev-parse' ? known : '' };
      },
      transport: async (grant, input) => {
        transfers += 1;
        expect(grant).toBe(credential);
        expect(input).toEqual({ operation: 'fetch', branch: 'main', oid: initial.oid, objectDirectory: initial.objectDirectory, negotiationOid: known });
        return { ...success, out: received };
      },
    });
    expect((await service.run(cwd, { kind, branch: 'main' })).code).toBe(kind === 'pull' ? 'pulled' : 'fetched');
    expect(transfers).toBe(1);
    expect(commands).toEqual([
      ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main^{commit}'],
      ['update-ref', 'refs/remotes/origin/main', received, known],
      ...(kind === 'pull' ? [['merge', '--ff-only', received]] : []),
    ]);
  });
}

for (const known of [undefined, '', 'a'.repeat(39), 'a'.repeat(65), 'g'.repeat(40), `${'a'.repeat(40)}\n${'b'.repeat(40)}`, '--upload-pack=fixture']) {
  test(`fetch omits an absent or invalid tracking tip ${JSON.stringify(known)}`, async () => {
    const fixture = setup();
    const service = createGithubProjectService({ ...fixture.deps,
      local: async (_path, args) => args[0] === 'rev-parse' ? { ...success, ok: known !== undefined, out: known ?? '' } : success,
      transport: async (_grant, input) => {
        expect(input).not.toHaveProperty('negotiationOid');
        return { ...success, out: 'b'.repeat(40) };
      },
    });
    expect((await service.run(cwd, { kind: 'fetch', branch: 'main' })).code).toBe('fetched');
  });
}

for (const stage of ['fetch', 'update-ref', 'merge'] as const) {
  test(`pull stops after ${stage} failure without exposing Git output`, async () => {
    const fixture = setup();
    const actions: string[] = [];
    const failure = { ...success, ok: false, err: credential.password };
    const service = createGithubProjectService({ ...fixture.deps,
      transport: async () => { actions.push('fetch'); return stage === 'fetch' ? failure : { ...success, out: 'b'.repeat(40) }; },
      local: async (_path, args) => {
        const action = args[0]!;
        actions.push(action);
        return action === stage ? failure : success;
      },
    });
    const result = await service.run(cwd, { kind: 'pull', branch: 'main' });
    expect(result.code).toBe('pull_refused');
    expect(JSON.stringify(result)).not.toContain(credential.password);
    expect(actions).toEqual(['rev-parse', 'fetch', ...(stage === 'fetch' ? [] : ['update-ref']), ...(stage === 'update-ref' ? ['rev-parse'] : []), ...(stage === 'merge' ? ['merge'] : [])]);
  });
}

for (const stage of ['initial', 'credential', 'fetch', 'update-ref'] as const) {
  test(`pull refuses ${stage} dirty state without later side effects`, async () => {
    const fixture = setup();
    const actions: string[] = [];
    if (stage === 'initial') fixture.facts({ ...initial, dirty: true });
    const service = createGithubProjectService({ ...fixture.deps,
      backend: () => ({ ...fixture.backend, credential: async () => {
        actions.push('credential');
        if (stage === 'credential') fixture.facts({ ...initial, dirty: true });
        return credential;
      } }),
      transport: async () => {
        actions.push('fetch');
        if (stage === 'fetch') fixture.facts({ ...initial, dirty: true });
        return { ...success, out: 'b'.repeat(40) };
      },
      local: async (_path, args) => {
        actions.push(args[0]!);
        if (stage === 'update-ref' && args[0] === 'update-ref') fixture.facts({ ...initial, dirty: true });
        return success;
      },
    });
    expect((await service.run(cwd, { kind: 'pull', branch: 'main' })).code).toBe('dirty');
    expect(actions).toEqual(stage === 'initial' ? [] : ['credential', 'rev-parse', ...(stage === 'credential' ? [] : ['fetch']), ...(stage === 'update-ref' ? ['update-ref'] : [])]);
  });
}

for (const cancelled of [false, true]) test(`a ${cancelled ? 'cancelled' : 'timed-out'} creation releases its owner and cannot settle a replacement run`, async () => {
  jest.useFakeTimers();
  try {
  const fixture = setup();
  const entered = deferred<void>();
  const finish = deferred<GithubPullRequestResult>();
  fixture.backend.createPullRequest = async () => { entered.resolve(); return finish.promise; };
  const service = createGithubProjectService({ ...fixture.deps, deadlineMs: 25 });
  const controller = new AbortController();
  const active = service.run(cwd, { kind: 'create-pr' }, controller.signal);
  await entered.promise;
  if (cancelled) {
    controller.abort();
    expect((await active).code).toBe('cancelled');
    expect((await service.run(cwd, { kind: 'push' })).code).toBe('busy');
  }
  jest.advanceTimersByTime(25);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect((await active).code).toBe(cancelled ? 'cancelled' : 'provider_unavailable');
  const pushed = deferred<void>();
  const releasePush = deferred<void>();
  fixture.deps.transport = async () => { pushed.resolve(); await releasePush.promise; return success; };
  fixture.backend.credential = async () => { pushed.resolve(); await releasePush.promise; return credential; };
  const replacement = service.run(cwd, { kind: 'push' });
  await pushed.promise;
  finish.resolve({ status: 'created', number: 7, url: 'https://github.com/example/design/pull/7' });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect((await service.run(cwd, { kind: 'push' })).code).toBe('busy');
  releasePush.resolve();
  expect((await replacement).code).toBe('pushed');
  } finally { jest.useRealTimers(); }
});

test('successive phases share the original whole-operation deadline', async () => {
  jest.useFakeTimers();
  try {
    const fixture = setup();
    const access = fixture.backend.repositoryAccess!;
    fixture.backend.repositoryAccess = async (repository) => { jest.advanceTimersByTime(40); return access(repository); };
    fixture.backend.credential = async () => { jest.advanceTimersByTime(40); return credential; };
    const entered = deferred<void>();
    const transfer = deferred<typeof success>();
    fixture.deps.transport = async () => { entered.resolve(); return transfer.promise; };
    const service = createGithubProjectService({ ...fixture.deps, deadlineMs: 100 });
    let settled = false;
    const active = service.run(cwd, { kind: 'create-pr' }).then((result) => { settled = true; return result; });
    await entered.promise;
    jest.advanceTimersByTime(19);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    expect((await service.run(cwd, { kind: 'push' })).code).toBe('busy');
    jest.advanceTimersByTime(1);
    expect((await active).code).toBe('provider_unavailable');
    expect(projectStateHeld(cwd)).not.toContain('github-project.operations');
    transfer.resolve(success);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fixture.calls).not.toContain('create');
    expect(fixture.calls).not.toContain('local');
  } finally { jest.useRealTimers(); }
});

for (const stage of ['access', 'creation'] as const) test(`a Project base change during ${stage} suppresses stale publication`, async () => {
  const fixture = setup();
  let baseBranch = initial.base;
  const access = fixture.backend.repositoryAccess!;
  fixture.backend.repositoryAccess = async (repository) => {
    if (stage === 'access') baseBranch = 'release';
    return access(repository);
  };
  const create = fixture.backend.createPullRequest;
  fixture.backend.createPullRequest = async (input) => { baseBranch = 'release'; return create(input); };
  const service = createGithubProjectService({ ...fixture.deps,
    project: () => ({ baseBranch }), facts: async (_path, base) => ({ ...initial, base }),
  });
  const result = await service.run(cwd, { kind: 'create-pr' });
  expect(result.code).toBe('changed');
  expect(result).not.toHaveProperty('url');
  expect(fixture.calls).toEqual(stage === 'access' ? ['credential'] : ['credential', 'push', 'local', 'create']);
});
