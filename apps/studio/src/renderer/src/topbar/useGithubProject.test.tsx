import '../testing/dom.js';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { GithubProjectCommand, GithubProjectResult } from '@studio/events';
import { measurement, row } from '@studio/git-ui/measurement-fixtures';
import { activeLocale, setLocale, t } from '@studio/i18n';
import { deferred, installBridge } from '../testing/bridge.js';
import { takeComplaints } from '../testing/dom.js';
import { resetGitStatusPrimeForTests, useGitStatusStore } from '../git-status/store.js';
import { githubProjectPress, githubProjectRoute, useGithubProject, type GithubProjectToast } from './useGithubProject.js';

const connected = () => row(measurement({ connectionMeasured: true, ahead: 1 }));
const originalLocale = activeLocale();
const created = { code: 'created', message: 'Pull request created', number: 42, url: 'https://github.com/example/design/pull/42' } as const;
let root: Root | undefined;
let container: HTMLDivElement | undefined;
let hook: ReturnType<typeof useGithubProject>;
let requests: { id: string; command: GithubProjectCommand }[];
let cancellations: { id: string }[];
let toasts: GithubProjectToast[];
let response: ReturnType<typeof deferred<GithubProjectResult>>;
const notify = (toast: GithubProjectToast): void => { toasts.push(toast); };

beforeEach(() => {
  resetGitStatusPrimeForTests();
  requests = [];
  cancellations = [];
  toasts = [];
  response = deferred<GithubProjectResult>();
  setLocale('en');
  takeComplaints();
  installBridge({
    githubProject: (request) => { requests.push(request); return response.promise; },
    cancelGithubProject: async (request) => { cancellations.push(request); },
    telemetryEvent: () => {},
  });
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = undefined;
  container?.remove();
  container = undefined;
  resetGitStatusPrimeForTests();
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
  await act(async () => { root!.render(<StrictMode><Probe project={project} onToast={onToast} /></StrictMode>); });
}

function measured(project: string, id = requests.at(-1)!.id): void {
  useGitStatusStore.getState().apply({ worktreePath: project, row: row(measurement({}, {}), { trigger: 'turn-end', requestIds: [id] }) });
}

describe('connected GitHub action routing', () => {
  it.each([
    ['create-pr', { kind: 'create-pr' }, 'github.project.prompt.create-pr'],
    ['push', { kind: 'push' }, 'github.project.prompt.push'],
    ['upload-changes', { kind: 'push' }, 'github.project.prompt.upload-changes'],
    ['download-changes', { kind: 'pull', branch: 'main' }, 'github.project.prompt.pull'],
  ] as const)('runs clean %s natively', (action, command, key) => {
    const route = githubProjectRoute(true, connected(), action);
    expect(route).toEqual({ kind: 'native', command, key });
    expect(githubProjectPress(route, false)).toEqual(route);
    expect(githubProjectPress(route, true, true)).toEqual({ kind: 'agent', key });
    expect(githubProjectPress(route, false, true)).toEqual({ kind: 'none' });
    expect(githubProjectRoute(false, connected(), action)).toEqual({ kind: 'agent' });
    for (const facts of [undefined, row(measurement()), row(measurement({ connectionMeasured: true, access: 'denied' })), row(measurement({ connectionMeasured: true, dirty: true }))]) {
      const agent = githubProjectRoute(true, facts, action);
      expect(agent).toEqual({ kind: 'agent', key });
      expect(githubProjectPress(agent, false)).toEqual({ kind: 'none' });
      const prompt = t(key, { base: 'main' });
      expect(prompt).toContain('github_project');
      expect(prompt).not.toMatch(/\bgh (?:pr|auth|repo)\b/);
    }
  });

  it('uses the measured base and does not mistake unpushed commits for uncommitted edits', () => {
    expect(githubProjectRoute(true, row(measurement({ connectionMeasured: true, aheadOfUpstream: true, baseBranch: 'release' })), 'download-changes')).toMatchObject({
      kind: 'native', command: { kind: 'pull', branch: 'release' },
    });
    for (const action of ['merge', 'open-in-browser'] as const) expect(githubProjectRoute(true, connected(), action)).toEqual({ kind: 'agent' });
  });
});

describe('GitHub project hook lifecycle', () => {
  it('claims the shared slot, sends only the request and survives toast callback changes', async () => {
    await render('project-one');
    const pending = hook.run('create-pr', { kind: 'create-pr' });
    await hook.run('push', { kind: 'push' });
    expect(requests).toHaveLength(1);
    expect(Object.keys(requests[0]!)).toEqual(['id', 'command']);
    expect(useGitStatusStore.getState().working['project-one']).toMatchObject({ route: 'native', phase: 'running', action: 'create-pr' });
    const updated: GithubProjectToast[] = [];
    await render('project-one', (toast) => { updated.push(toast); });
    response.settle(created);
    await pending;
    expect(useGitStatusStore.getState().working['project-one']).toMatchObject({ phase: 'answered' });
    expect(toasts).toEqual([{ body: created.message, type: 'info' }]);
    expect(updated).toEqual([]);
    expect(cancellations).toEqual([]);
    measured('project-one');
    expect(useGitStatusStore.getState().working['project-one']).toBeUndefined();
  });

  it('does not invoke without an active Project or overwrite an agent press', async () => {
    await render();
    await hook.run('push', { kind: 'push' });
    await render('project-one');
    useGitStatusStore.setState({ working: { 'project-one': { clickedAt: 0, action: 'push', fromState: 'push' } } });
    await hook.run('push', { kind: 'push' });
    expect(requests).toEqual([]);
  });

  it('cancels on project switch and ignores a stale completion', async () => {
    await render('project-one');
    const pending = hook.run('create-pr', { kind: 'create-pr' });
    const oldId = requests[0]!.id;
    const oldResponse = response;
    await render('project-two');
    response = deferred<GithubProjectResult>();
    const next = hook.run('push', { kind: 'push' });
    expect(cancellations).toEqual([{ id: oldId }]);
    expect(useGitStatusStore.getState().working['project-one']).toBeUndefined();
    oldResponse.settle(created);
    await pending;
    expect(toasts).toEqual([]);
    expect(useGitStatusStore.getState().working['project-two']).toMatchObject({ phase: 'running' });
    measured('project-two');
    response.settle({ code: 'pushed', message: 'Pushed' });
    await next;
    expect(toasts).toEqual([{ body: 'Pushed', type: 'info' }]);
  });

  it('cancels on unmount and suppresses a late failure toast', async () => {
    await render('project-one');
    const pending = hook.run('create-pr', { kind: 'create-pr' });
    await act(async () => { root!.unmount(); });
    root = undefined;
    response.refuse(new Error('private transport details'));
    await pending;
    expect(cancellations).toEqual([{ id: requests[0]!.id }]);
    expect(useGitStatusStore.getState().working['project-one']).toBeUndefined();
    expect(toasts).toEqual([]);
  });

  it('cancels when the active Project is covered and ignores completion after reattachment', async () => {
    await render('project-one');
    const pending = hook.run('push', { kind: 'push' });
    await render();
    await render('project-one');
    response.settle({ code: 'pushed', message: 'Pushed' });
    await pending;
    expect(cancellations).toHaveLength(1);
    expect(toasts).toEqual([]);
  });

  it.each(['reply', 'rejection', 'synchronous throw'])('shows only the safe refusal message for %s', async (kind) => {
    await render('project-one');
    if (kind === 'synchronous throw') installBridge({ githubProject: () => { throw new Error('private details'); }, telemetryEvent: () => {} });
    const pending = hook.run('push', { kind: 'push' });
    if (kind === 'reply') response.settle({ code: 'forbidden', message: 'Publishing refused' });
    else if (kind === 'rejection') response.refuse(new Error('private details'));
    await pending;
    expect(toasts).toEqual([{ body: kind === 'reply' ? 'Publishing refused' : t('github.project.provider_unavailable'), type: 'error' }]);
    if (kind === 'reply') measured('project-one');
    expect(useGitStatusStore.getState().working['project-one']).toBeUndefined();
  });
});
