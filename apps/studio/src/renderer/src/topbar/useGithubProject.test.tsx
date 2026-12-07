import '../testing/dom.js';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { GithubProjectCommand, GithubProjectResult, GitMeasurement, GitSnapshotRow, RendererTelemetryEvent } from '@studio/events';
import { GIT_PILL_SHIPPED_DEFAULTS } from '@studio/events';
import { pillStateOf } from '@studio/git-ui/derive';
import { activeLocale, setLocale, t } from '@studio/i18n';
import { deferred, installBridge } from '../testing/bridge.js';
import { takeComplaints } from '../testing/dom.js';
import { actionFor } from '../git-status/press.js';
import { createGithubProjectOperation, githubProjectPress, githubProjectRoute, useGithubProject, type GithubProjectToast } from './useGithubProject.js';

function row(measurement: Partial<GitMeasurement> = {}): GitSnapshotRow {
  return {
    measurement: {
      gitInstalled: true, ghInstalled: true, ghAuthed: true,
      connectionMeasured: true, access: 'granted', origin: 'github', head: 'branch',
      baseBranch: 'main', baseExists: true, ahead: 1, behind: 0, dirty: false, aheadOfUpstream: false,
      ...measurement,
    },
    measuredAt: '2026-01-01T00:00:00.000Z', trigger: 'open', stale: false,
  };
}

const originalLocale = activeLocale();
let root: Root | undefined;
let container: HTMLDivElement | undefined;
let hook: ReturnType<typeof useGithubProject>;
let requests: { id: string; command: GithubProjectCommand }[];
let cancellations: { id: string }[];
let toasts: GithubProjectToast[];
let response: ReturnType<typeof deferred<GithubProjectResult>>;

const notify = (toast: GithubProjectToast): void => { toasts.push(toast); };
const bridge = () => ({
  githubProject: (request: { id: string; command: GithubProjectCommand }): Promise<GithubProjectResult> => {
    requests.push(request);
    return response.promise;
  },
  cancelGithubProject: async (request: { id: string }): Promise<void> => { cancellations.push(request); },
});

beforeEach(() => {
  requests = [];
  cancellations = [];
  toasts = [];
  response = deferred<GithubProjectResult>();
  setLocale('en');
  takeComplaints();
  installBridge(bridge());
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = undefined;
  container?.remove();
  container = undefined;
  setLocale(originalLocale);
  expect(takeComplaints()).toEqual([]);
});

function Probe({ project, onToast = notify }: { project?: string; onToast?: typeof notify }): null {
  hook = useGithubProject(project, onToast);
  return null;
}

async function render(project?: string, onToast = notify): Promise<void> {
  if (root === undefined) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  await act(async () => { root!.render(<Probe project={project} onToast={onToast} />); });
}

describe('connected GitHub action routing', () => {
  it.each([
    ['create-pr', { kind: 'create-pr' }, 'github.project.prompt.create-pr'],
    ['push', { kind: 'push' }, 'github.project.prompt.push'],
    ['upload-changes', { kind: 'push' }, 'github.project.prompt.upload-changes'],
    ['download-changes', { kind: 'pull', branch: 'main' }, 'github.project.prompt.pull'],
  ] as const)('runs clean %s natively', (action, command, key) => {
    expect(githubProjectRoute(true, row(), action)).toEqual({ kind: 'native', command, key });
  });

  it('uses the measured base branch for a pull', () => {
    expect(githubProjectRoute(true, row({ baseBranch: 'release' }), 'download-changes')).toEqual({
      kind: 'native', command: { kind: 'pull', branch: 'release' }, key: 'github.project.prompt.pull',
    });
  });

  it('does not treat unpushed commits as uncommitted edits', () => {
    expect(githubProjectRoute(true, row({ aheadOfUpstream: true }), 'upload-changes').kind).toBe('native');
  });

  it.each([
    ['create-pr', 'github.project.prompt.create-pr'],
    ['push', 'github.project.prompt.push'],
    ['upload-changes', 'github.project.prompt.upload-changes'],
    ['download-changes', 'github.project.prompt.pull'],
  ] as const)('keeps dirty %s on the connected agent prompt', (action, key) => {
    expect(githubProjectRoute(true, row({ dirty: true }), action)).toEqual({ kind: 'agent', key });
  });

  it('preserves legacy routing with the flag off or without measured connected access', () => {
    for (const action of ['create-pr', 'push', 'upload-changes', 'download-changes'] as const) {
      expect(githubProjectRoute(false, row(), action)).toEqual({ kind: 'legacy' });
      expect(githubProjectRoute(true, undefined, action)).toEqual({ kind: 'legacy' });
      for (const measurement of [
        { connectionMeasured: false }, { connectionMeasured: undefined }, { access: 'denied' }, { access: 'unknown' },
      ] satisfies Partial<GitMeasurement>[]) {
        expect(githubProjectRoute(true, row(measurement), action)).toEqual({ kind: 'legacy' });
      }
    }
  });

  it('leaves unrelated agent actions unchanged', () => {
    for (const action of ['merge', 'fix-checks', 'resolve-conflicts', 'open-in-browser'] as const) {
      expect(githubProjectRoute(true, row(), action)).toEqual({ kind: 'legacy' });
    }
  });

  it.each(['merge', 'open-in-browser'] as const)('does not claim native availability for the %s default', (ready) => {
    const measured = row({
      pr: {
        number: 1, url: 'https://github.com/example/project/pull/1', state: 'OPEN',
        isDraft: false, mergeStateStatus: 'CLEAN', checks: 'passing', baseRefName: 'main',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    });
    const state = pillStateOf(measured, { ...GIT_PILL_SHIPPED_DEFAULTS, ready }, false);
    expect(state.id).toBe('ready-to-merge');
    const nativeAvailable = githubProjectRoute(true, measured, state.id).kind === 'native';
    expect(nativeAvailable).toBe(false);
    expect(actionFor(state, nativeAvailable)).toEqual(ready === 'merge'
      ? { kind: 'none' }
      : { kind: 'open-browser', url: 'https://github.com/example/project/pull/1' });
  });

  it.each(['create-pr', 'push', 'upload-changes', 'download-changes'] as const)('allows native %s clicks without an agent session', (action) => {
    const route = githubProjectRoute(true, row(), action);
    expect(githubProjectPress(route, false)).toEqual(route);
    expect(githubProjectPress(route, false).kind).toBe('native');
  });

  it('does not send a dirty or legacy click when the agent is unavailable', () => {
    for (const action of ['create-pr', 'push', 'upload-changes', 'download-changes'] as const) {
      expect(githubProjectPress(githubProjectRoute(true, row({ dirty: true }), action), false)).toEqual({ kind: 'none' });
      expect(githubProjectPress(githubProjectRoute(false, row(), action), false)).toEqual({ kind: 'none' });
      expect(githubProjectPress(githubProjectRoute(false, row(), action), true)).toEqual({ kind: 'legacy' });
    }
  });

  it('preserves queued agent actions instead of bypassing them with a native click', () => {
    const route = githubProjectRoute(true, row(), 'upload-changes');
    expect(githubProjectPress(route, true, true)).toEqual({ kind: 'agent', key: 'github.project.prompt.upload-changes' });
    expect(githubProjectPress(route, false, true)).toEqual({ kind: 'none' });
  });
});

describe('GitHub project operations', () => {
  it('claims busy synchronously and sends only a UUID and command', async () => {
    const operation = createGithubProjectOperation('project-one', bridge, notify);
    const pending = operation.run('push', { kind: 'push' });
    await operation.run('create-pr', { kind: 'create-pr' });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(requests[0]).toEqual({ id: requests[0]!.id, command: { kind: 'push' } });
    expect(operation.getSnapshot()).toEqual({ phase: 'running', id: requests[0]!.id, action: 'push', fromState: 'push', startedAt: expect.any(Number) });
    expect(operation.isBusy()).toBe(true);
    response.settle({ code: 'pushed', message: 'Commits pushed to GitHub.' });
    await pending;
    expect(operation.getSnapshot()).toEqual({ phase: 'idle' });
    expect(operation.isBusy()).toBe(false);
    expect(toasts).toEqual([{ body: 'Commits pushed to GitHub.', type: 'info' }]);
  });

  it('does not invoke an action without an active project', async () => {
    const operation = createGithubProjectOperation(undefined, bridge, notify);
    await operation.run('push', { kind: 'push' });
    expect(requests).toEqual([]);
    expect(operation.getSnapshot()).toEqual({ phase: 'detached' });
  });

  it.each(['created', 'pushed', 'pulled', 'fetched'] as const)('uses the provided %s message for a success toast', async (code) => {
    const operation = createGithubProjectOperation('project-one', bridge, notify);
    const pending = operation.run('create-pr', { kind: 'create-pr' });
    response.settle(code === 'created'
      ? { code, message: t('github.project.created'), number: 1, url: 'https://github.com/example/project/pull/1' }
      : { code, message: t(`github.project.${code}`) });
    await pending;
    expect(toasts).toEqual([{ body: t(`github.project.${code}`), type: 'info' }]);
  });

  it('uses the provided refusal message without adding error details', async () => {
    const operation = createGithubProjectOperation('project-one', bridge, notify);
    const pending = operation.run('push', { kind: 'push' });
    response.settle({ code: 'push_refused', message: t('github.project.push_refused') });
    await pending;
    expect(toasts).toEqual([{ body: t('github.project.push_refused'), type: 'error' }]);
    expect(operation.getSnapshot()).toEqual({ phase: 'idle' });
  });

  it('localizes rejected IPC without exposing the exception', async () => {
    setLocale('ja');
    const operation = createGithubProjectOperation('project-one', bridge, notify);
    const pending = operation.run('push', { kind: 'push' });
    response.refuse(new Error('request failed: credential=secret-value'));
    await pending;
    expect(toasts).toEqual([{ body: t('github.project.provider_unavailable'), type: 'error' }]);
    expect(operation.isBusy()).toBe(false);
  });

  it('localizes a synchronous transport refusal too', async () => {
    const operation = createGithubProjectOperation('project-one', () => { throw new Error('transport closed'); }, notify);
    await operation.run('push', { kind: 'push' });
    expect(toasts).toEqual([{ body: t('github.project.provider_unavailable'), type: 'error' }]);
    expect(operation.isBusy()).toBe(false);
  });

  it('cancels only its operation and ignores its result while a newer operation runs', async () => {
    const operation = createGithubProjectOperation('project-one', bridge, notify);
    const previousResponse = response;
    const previous = operation.run('push', { kind: 'push' });
    const previousId = requests[0]!.id;
    await operation.detach();
    await operation.detach();
    expect(cancellations).toEqual([{ id: previousId }]);
    expect(operation.getSnapshot()).toEqual({ phase: 'detached' });
    operation.attach();
    response = deferred<GithubProjectResult>();
    const current = operation.run('download-changes', { kind: 'pull', branch: 'main' });
    expect(requests[1]!.id).not.toBe(previousId);
    previousResponse.settle({ code: 'pushed', message: t('github.project.pushed') });
    await previous;
    expect(toasts).toEqual([]);
    expect(operation.getSnapshot()).toEqual({ phase: 'running', id: requests[1]!.id, action: 'download-changes', fromState: 'download-changes', startedAt: expect.any(Number) });
    response.settle({ code: 'pulled', message: t('github.project.pulled') });
    await current;
    expect(toasts).toEqual([{ body: t('github.project.pulled'), type: 'info' }]);
  });

  it('retires locally even if cancellation IPC fails and ignores a late rejection', async () => {
    const operation = createGithubProjectOperation('project-one', () => ({
      ...bridge(), cancelGithubProject: async () => { throw new Error('transport closed'); },
    }), notify);
    const pending = operation.run('push', { kind: 'push' });
    await operation.detach();
    response.refuse(new Error('request interrupted'));
    await pending;
    expect(toasts).toEqual([]);
    expect(operation.isBusy()).toBe(false);
    expect(operation.getSnapshot()).toEqual({ phase: 'detached' });
  });

  it.each(['pushed', 'cancelled'] as const)('keeps detached terminal after a late %s result', async (code) => {
    const operation = createGithubProjectOperation('project-one', bridge, notify);
    const pending = operation.run('push', { kind: 'push' });
    await operation.detach();
    await operation.run('push', { kind: 'push' });
    response.settle({ code, message: t(`github.project.${code}`) });
    await pending;
    expect(requests).toHaveLength(1);
    expect(toasts).toEqual([]);
    expect(operation.getSnapshot()).toEqual({ phase: 'detached' });
  });

  it('does not let late cancellation overwrite a newly attached operation', async () => {
    const cancellation = deferred<void>();
    const operation = createGithubProjectOperation('project-one', () => ({
      ...bridge(), cancelGithubProject: (request: { id: string }) => {
        cancellations.push(request);
        return cancellation.promise;
      },
    }), notify);
    const previousResponse = response;
    const previous = operation.run('push', { kind: 'push' });
    const detaching = operation.detach();
    expect(operation.getSnapshot()).toEqual({ phase: 'detached' });
    operation.attach();
    response = deferred<GithubProjectResult>();
    const current = operation.run('download-changes', { kind: 'pull', branch: 'main' });
    cancellation.settle();
    await detaching;
    expect(cancellations).toEqual([{ id: requests[0]!.id }]);
    expect(operation.getSnapshot()).toEqual({ phase: 'running', id: requests[1]!.id, action: 'download-changes', fromState: 'download-changes', startedAt: expect.any(Number) });
    previousResponse.settle({ code: 'cancelled', message: t('github.project.cancelled') });
    await previous;
    expect(toasts).toEqual([]);
    response.settle({ code: 'pulled', message: t('github.project.pulled') });
    await current;
    expect(toasts).toEqual([{ body: t('github.project.pulled'), type: 'info' }]);
  });
});

describe('native GitHub publication telemetry', () => {
  it.each([
    ['pushed', 'advanced'], ['push_refused', 'refused'], ['no_changes', 'unchanged'], ['cancelled', 'cancelled'],
  ] as const)('records exactly one click and %s settlement', async (code, outcome) => {
    const events: RendererTelemetryEvent[] = [];
    const operation = createGithubProjectOperation('project-one', bridge, notify, (event) => { events.push(event); });
    const active = operation.run('push', { kind: 'push' }, 'create-pr');
    await operation.run('push', { kind: 'push' });
    response.settle({ code, message: t(`github.project.${code}`) });
    await active;
    expect(events).toHaveLength(2);
    expect(events[0]).toEqual({ event: 'git_pill_clicked', properties: {
      worktreePath: 'project-one', state: 'create-pr', action: 'push', route: 'native',
    } });
    expect(events[1]).toMatchObject({ event: 'git_pill_outcome', properties: {
      worktreePath: 'project-one', from_state: 'create-pr', action: 'push', route: 'native', outcome, duration_ms: expect.any(Number),
    } });
  });

  it('records cancellation once and ignores the retired response', async () => {
    const events: RendererTelemetryEvent[] = [];
    const operation = createGithubProjectOperation('project-one', bridge, notify, (event) => { events.push(event); });
    const active = operation.run('create-pr', { kind: 'create-pr' });
    await operation.detach();
    await operation.detach();
    response.settle({ code: 'created', number: 7, url: 'https://github.com/example/design/pull/7', message: t('github.project.created') });
    await active;
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ event: 'git_pill_outcome', properties: { outcome: 'cancelled', route: 'native' } });
    expect(toasts).toEqual([]);
  });
});

describe('GitHub project hook lifecycle', () => {
  it('publishes a busy action without an agent session and clears it on completion', async () => {
    await render('project-one');
    let pending!: Promise<void>;
    await act(async () => { pending = hook.run('upload-changes', { kind: 'push' }); });
    expect(hook.busyAction).toBe('upload-changes');
    expect(hook.phase).toEqual({ phase: 'running', id: requests[0]!.id, action: 'upload-changes', fromState: 'upload-changes', startedAt: expect.any(Number) });
    await act(async () => { response.settle({ code: 'pushed', message: t('github.project.pushed') }); await pending; });
    expect(hook.busyAction).toBeUndefined();
    expect(hook.phase).toEqual({ phase: 'idle' });
  });

  it('cancels on project switch and ignores a stale completion', async () => {
    await render('project-one');
    const previousHook = hook;
    let pending!: Promise<void>;
    await act(async () => { pending = hook.run('push', { kind: 'push' }); });
    await render('project-two');
    expect(cancellations).toEqual([{ id: requests[0]!.id }]);
    expect(hook.phase).toEqual({ phase: 'idle' });
    await previousHook.run('push', { kind: 'push' });
    expect(requests).toHaveLength(1);
    await act(async () => { response.settle({ code: 'pushed', message: t('github.project.pushed') }); await pending; });
    expect(toasts).toEqual([]);
  });

  it('cancels when the active project is covered during a switch', async () => {
    await render('project-one');
    let pending!: Promise<void>;
    await act(async () => { pending = hook.run('push', { kind: 'push' }); });
    await render(undefined);
    expect(cancellations).toEqual([{ id: requests[0]!.id }]);
    expect(hook.phase).toEqual({ phase: 'detached' });
    await act(async () => { response.refuse(new Error('request interrupted')); await pending; });
    expect(toasts).toEqual([]);
  });

  it('cancels on unmount and suppresses a late failure toast', async () => {
    await render('project-one');
    let pending!: Promise<void>;
    await act(async () => { pending = hook.run('push', { kind: 'push' }); });
    await act(async () => { root!.unmount(); root = undefined; });
    expect(cancellations).toEqual([{ id: requests[0]!.id }]);
    await hook.run('push', { kind: 'push' });
    expect(requests).toHaveLength(1);
    await act(async () => { response.refuse(new Error('request interrupted')); await pending; });
    expect(toasts).toEqual([]);
  });

  it('keeps the operation running when the toast callback changes', async () => {
    await render('project-one');
    let pending!: Promise<void>;
    await act(async () => { pending = hook.run('push', { kind: 'push' }); });
    const latestToasts: GithubProjectToast[] = [];
    await render('project-one', (toast) => { latestToasts.push(toast); });
    expect(cancellations).toEqual([]);
    expect(hook.busyAction).toBe('push');
    await act(async () => { response.settle({ code: 'pushed', message: t('github.project.pushed') }); await pending; });
    expect(toasts).toEqual([]);
    expect(latestToasts).toEqual([{ body: t('github.project.pushed'), type: 'info' }]);
  });
});
