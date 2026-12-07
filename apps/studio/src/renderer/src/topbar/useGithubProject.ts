import { useCallback, useLayoutEffect } from 'react';
import type { ToastType } from '@astryxdesign/core/Toast';
import type { GithubProjectCommand, GithubProjectResult, GitSnapshotRow } from '@studio/events';
import type { GitPillStateId } from '@studio/git-ui/state';
import { t, type StringKey } from '@studio/i18n';
import { studio } from '../bridge.js';
import { useGitStatusStore, type GitPillAction } from '../git-status/store.js';
import { ignoreRefusal } from '../refusal.js';

export type GithubProjectRoute =
  | { kind: 'native'; command: GithubProjectCommand; key: StringKey }
  | { kind: 'agent'; key?: StringKey };

export function githubProjectRoute(enabled: boolean, row: GitSnapshotRow | undefined, action: GitPillAction): GithubProjectRoute {
  if (!enabled) return { kind: 'agent' };
  const publishing = (command: GithubProjectCommand, key: StringKey): GithubProjectRoute =>
    row?.measurement.connectionMeasured === true && row.measurement.access === 'granted' && !row.measurement.dirty
      ? { kind: 'native', command, key } : { kind: 'agent', key };
  switch (action) {
    case 'create-pr':
      return publishing({ kind: 'create-pr' }, 'github.project.prompt.create-pr');
    case 'push':
      return publishing({ kind: 'push' }, 'github.project.prompt.push');
    case 'upload-changes':
      return publishing({ kind: 'push' }, 'github.project.prompt.upload-changes');
    case 'download-changes':
      return publishing({ kind: 'pull', branch: row?.measurement.baseBranch }, 'github.project.prompt.pull');
    default:
      return { kind: 'agent' };
  }
}

export function githubProjectPress(route: GithubProjectRoute, canSubmit: boolean, queued = false): GithubProjectRoute | { kind: 'none' } {
  if (route.kind === 'native' && !queued) return route;
  if (!canSubmit) return { kind: 'none' };
  return route.kind === 'native' ? { kind: 'agent', key: route.key } : route;
}

export interface GithubProjectToast {
  body: string;
  type: ToastType;
}

export function githubProjectToast(result: Pick<GithubProjectResult, 'code' | 'message'>): GithubProjectToast {
  const success = result.code === 'created' || result.code === 'pushed' || result.code === 'pulled' || result.code === 'fetched';
  return { body: result.message, type: success ? 'info' : 'error' };
}

export function useGithubProject(project: string | undefined, notify: (toast: GithubProjectToast) => void) {
  const run = useCallback(async (action: GitPillAction, command: GithubProjectCommand, fromState?: GitPillStateId): Promise<void> => {
    if (project === undefined) return;
    const id = crypto.randomUUID();
    const store = useGitStatusStore.getState();
    if (!store.startNative(project, action, id, fromState)) return;
    let result: GithubProjectResult;
    let refused = false;
    try {
      result = await studio().githubProject({ id, command });
    } catch {
      refused = true;
      result = { code: 'provider_unavailable', message: t('github.project.provider_unavailable') };
    }
    const accepted = refused ? store.endNative(project, id, 'refused') : store.answerNative(project, id, result);
    if (accepted) notify(githubProjectToast(result));
  }, [project, notify]);
  useLayoutEffect(() => () => {
    if (project === undefined) return;
    const store = useGitStatusStore.getState();
    const entry = store.working[project];
    if (entry?.route !== 'native' || !store.endNative(project, entry.id, 'cancelled')) return;
    void (async () => { await studio().cancelGithubProject({ id: entry.id }); })()
      .catch(ignoreRefusal('github-project', 'cancelGithubProject'));
  }, [project]);
  return { run };
}
