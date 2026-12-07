import { useLayoutEffect, useMemo, useSyncExternalStore } from 'react';
import type { ToastType } from '@astryxdesign/core/Toast';
import type { GithubProjectCommand, GithubProjectResult, GitSnapshotRow, StudioBridge, RendererTelemetryEvent, GitPillOutcome } from '@studio/events';
import { pillStateOf } from '@studio/git-ui/derive';
import { t, type StringKey } from '@studio/i18n';
import { studio } from '../bridge.js';
import { sendTelemetry, useGitStatusStore, type GitPillAction } from '../git-status/store.js';
import { ignoreRefusal } from '../refusal.js';

export type GithubProjectRoute =
  | { kind: 'legacy' }
  | { kind: 'native'; command: GithubProjectCommand; key: StringKey }
  | { kind: 'agent'; key: StringKey };

export function githubProjectRoute(enabled: boolean, row: GitSnapshotRow | undefined, action: GitPillAction): GithubProjectRoute {
  if (!enabled || row?.measurement.connectionMeasured !== true || row.measurement.access !== 'granted') return { kind: 'legacy' };
  const { dirty, baseBranch } = row.measurement;
  switch (action) {
    case 'create-pr':
      return dirty ? { kind: 'agent', key: 'github.project.prompt.create-pr' } : { kind: 'native', command: { kind: 'create-pr' }, key: 'github.project.prompt.create-pr' };
    case 'push':
      return dirty ? { kind: 'agent', key: 'github.project.prompt.push' } : { kind: 'native', command: { kind: 'push' }, key: 'github.project.prompt.push' };
    case 'upload-changes':
      return dirty ? { kind: 'agent', key: 'github.project.prompt.upload-changes' } : { kind: 'native', command: { kind: 'push' }, key: 'github.project.prompt.upload-changes' };
    case 'download-changes':
      return dirty ? { kind: 'agent', key: 'github.project.prompt.pull' } : { kind: 'native', command: { kind: 'pull', branch: baseBranch }, key: 'github.project.prompt.pull' };
    default:
      return { kind: 'legacy' };
  }
}

export function githubProjectPress(route: GithubProjectRoute, canSubmit: boolean, queued = false): GithubProjectRoute | { kind: 'none' } {
  if (route.kind === 'native' && !queued) return route;
  if (!canSubmit) return { kind: 'none' };
  return route.kind === 'native' ? { kind: 'agent', key: route.key } : route;
}

export type GithubProjectPhase =
  | { phase: 'detached' }
  | { phase: 'idle' }
  | { phase: 'running'; id: string; action: GitPillAction; fromState: GitPillAction; startedAt: number };

export interface GithubProjectToast {
  body: string;
  type: ToastType;
}

export function githubProjectToast(result: Pick<GithubProjectResult, 'code' | 'message'>): GithubProjectToast {
  const success = result.code === 'created' || result.code === 'pushed' || result.code === 'pulled' || result.code === 'fetched';
  return { body: result.message, type: success ? 'info' : 'error' };
}

function githubProjectOutcome(code: GithubProjectResult['code']): GitPillOutcome {
  switch (code) {
    case 'created': case 'pushed': case 'pulled': case 'fetched': return 'advanced';
    case 'no_changes': return 'unchanged';
    case 'cancelled': return 'cancelled';
    default: return 'refused';
  }
}

type GithubProjectBridge = Pick<StudioBridge, 'githubProject' | 'cancelGithubProject'>;

export function createGithubProjectOperation(project: string | undefined, bridge: () => GithubProjectBridge, notify: (toast: GithubProjectToast) => void, report: (event: RendererTelemetryEvent) => void = sendTelemetry) {
  let phase: GithubProjectPhase = { phase: project === undefined ? 'detached' : 'idle' };
  const listeners = new Set<() => void>();
  const publish = (next: GithubProjectPhase): void => {
    phase = next;
    for (const listener of listeners) listener();
  };
  const isBusy = (): boolean => phase.phase === 'running';
  const isCurrent = (operation: GithubProjectPhase): boolean => phase === operation;
  const settled = (operation: Extract<GithubProjectPhase, { phase: 'running' }>, outcome: GitPillOutcome): void => {
    if (project === undefined) return;
    const store = useGitStatusStore.getState();
    const toState = pillStateOf(store.rows[project], store.defaults, false).id;
    report({ event: 'git_pill_outcome', properties: {
      worktreePath: project, from_state: operation.fromState, to_state: toState, action: operation.action,
      route: 'native', outcome, duration_ms: Math.max(0, Date.now() - operation.startedAt),
    } });
  };
  const run = async (action: GitPillAction, command: GithubProjectCommand, fromState = action): Promise<void> => {
    if (project === undefined || phase.phase !== 'idle') return;
    const operation: Extract<GithubProjectPhase, { phase: 'running' }> = { phase: 'running', id: crypto.randomUUID(), action, fromState, startedAt: Date.now() };
    publish(operation);
    report({ event: 'git_pill_clicked', properties: { worktreePath: project, state: fromState, action, route: 'native' } });
    let result: GithubProjectResult;
    try {
      result = await bridge().githubProject({ id: operation.id, command });
    } catch {
      result = { code: 'provider_unavailable', message: t('github.project.provider_unavailable') };
    }
    if (!isCurrent(operation)) return;
    publish({ phase: 'idle' });
    settled(operation, githubProjectOutcome(result.code));
    notify(githubProjectToast(result));
  };
  const attach = (): void => {
    if (project !== undefined && phase.phase === 'detached') publish({ phase: 'idle' });
  };
  const detach = async (): Promise<void> => {
    const operation = phase.phase === 'running' ? phase : undefined;
    const id = operation?.id;
    if (phase.phase !== 'detached') publish({ phase: 'detached' });
    if (operation !== undefined) settled(operation, 'cancelled');
    if (id === undefined) return;
    try {
      await bridge().cancelGithubProject({ id });
    } catch (error) {
      ignoreRefusal('github-project', 'cancelGithubProject')(error);
    }
  };
  return {
    attach,
    detach,
    getSnapshot: (): GithubProjectPhase => phase,
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    isBusy,
    setNotify(next: typeof notify): void { notify = next; },
    run,
  };
}

export function useGithubProject(project: string | undefined, notify: (toast: GithubProjectToast) => void) {
  const operation = useMemo(() => createGithubProjectOperation(project, studio, () => {}), [project]);
  useLayoutEffect(() => { operation.setNotify(notify); }, [operation, notify]);
  const phase = useSyncExternalStore(operation.subscribe, operation.getSnapshot);
  useLayoutEffect(() => {
    operation.attach();
    return () => { void operation.detach(); };
  }, [operation]);
  return {
    phase,
    busyAction: phase.phase === 'running' ? phase.action : undefined,
    isBusy: operation.isBusy,
    run: operation.run,
  };
}
