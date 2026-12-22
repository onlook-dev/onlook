import { useEffect, useState } from 'react';
import { agentAppView, hasAgentApp, shownAgentApps, type AgentAppsState } from '../agent/agentApps.js';

/** Where a setup step stands: nothing tried, a try under way, a try that failed, or one that worked. */
export type SetupProgress = 'clean' | 'started' | 'failed' | 'done';

export const NOT_WORKING_AFTER_MS = 45_000;

/** Shown once a try failed, once one has run this long without working, or on arrival while one is unfinished; then kept. */
export function useNotWorkingShown(progress: SetupProgress): boolean {
  const [isShown, setShown] = useState(progress === 'failed' || progress === 'started');
  const [isWaiting, setWaiting] = useState(false);
  if (!isShown && progress === 'failed') setShown(true);
  if (!isWaiting && progress === 'started') setWaiting(true);
  if (isWaiting && progress === 'done') setWaiting(false);
  useEffect(() => {
    if (isShown || !isWaiting) return undefined;
    const timer = setTimeout(() => setShown(true), NOT_WORKING_AFTER_MS);
    return () => clearTimeout(timer);
  }, [isShown, isWaiting]);
  return isShown;
}

type AgentAppsFacts = Parameters<typeof hasAgentApp>[0] & Pick<AgentAppsState, 'busy' | 'failures' | 'reached' | 'connecting' | 'copied'>;

export function agentAppsProgress(state: AgentAppsFacts): SetupProgress {
  const views = shownAgentApps(state.rows, state.isCloudOn).map((row) => agentAppView(row, state));
  if (views.some((view) => view.status === 'sign-in-failed' || view.status === 'failed')) return 'failed';
  if (hasAgentApp(state)) return 'done';
  const isTrying = state.busy.length > 0 || state.connecting.length > 0 || state.copied !== null || views.some((view) => view.status === 'signing-in');
  return isTrying ? 'started' : 'clean';
}
