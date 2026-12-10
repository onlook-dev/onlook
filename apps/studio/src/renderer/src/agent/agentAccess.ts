import { create } from 'zustand';
import type { AgentAccessGrant, AgentAccessKind, AgentAppId, OnlookState } from '@studio/events';
import type { StringKey, StringParams } from '@studio/i18n';
import { studio } from '../bridge.js';
import { ignoreRefusal } from '../refusal.js';

/** `hidden`: hosted MCP is off for this launch, or nobody is signed in. */
type AgentAccessPhase = 'hidden' | 'loading' | 'ready' | 'failed';

export interface AgentAccessState {
  phase: AgentAccessPhase;
  grants: AgentAccessGrant[];
  /** When the list was read; its last-used times are told against this. */
  loadedAt: number;
  revoking: string | null;
  revokeFailed: string | null;
}

const INITIAL: AgentAccessState = { phase: 'hidden', grants: [], loadedAt: 0, revoking: null, revokeFailed: null };

export const useAgentAccessStore = create<AgentAccessState>(() => INITIAL);

let loads = 0;
let session = 0;
let revoked = new Set<string>();

export async function loadAgentAccess(): Promise<void> {
  const load = ++loads;
  useAgentAccessStore.setState((state) => (state.phase === 'ready' ? {} : { phase: 'loading' }));
  try {
    const answer = await studio().agentAccessList();
    if (load !== loads) return;
    useAgentAccessStore.setState(answer.status === 'ok'
      ? { phase: 'ready', grants: answer.grants.filter((grant) => !revoked.has(grant.clientId)), loadedAt: Date.now() }
      : { ...INITIAL });
  } catch {
    if (load === loads) useAgentAccessStore.setState({ phase: 'failed', grants: [], revokeFailed: null });
  }
}

export function hideAgentAccess(): void {
  loads += 1;
  session += 1;
  revoked = new Set();
  useAgentAccessStore.setState({ ...INITIAL });
}

/** True once the cloud has revoked the grant. */
export async function revokeAgentAccess(clientId: string): Promise<boolean> {
  if (useAgentAccessStore.getState().revoking !== null) return false;
  const startedIn = session;
  useAgentAccessStore.setState({ revoking: clientId, revokeFailed: null });
  try {
    await studio().agentAccessRevoke(clientId);
    if (startedIn !== session) return true;
    revoked.add(clientId);
    useAgentAccessStore.setState((state) => ({ revoking: null, grants: state.grants.filter((grant) => grant.clientId !== clientId) }));
    return true;
  } catch {
    if (startedIn === session) useAgentAccessStore.setState({ revoking: null, revokeFailed: clientId });
    return false;
  }
}

function accountOf(state: OnlookState): string | null {
  return state.session === 'signed-in' ? `signed-in:${state.sessionEpoch ?? 0}` : null;
}

let watchers = 0;
let stopWatching: (() => void) | undefined;

/** Every surface that shows the list watches; the list is read once for all of them and hidden when the last one stops. */
export function watchAgentAccess(): () => void {
  watchers += 1;
  if (watchers === 1) stopWatching = followAccount();
  let isStopped = false;
  return () => {
    if (isStopped) return;
    isStopped = true;
    watchers -= 1;
    if (watchers > 0) return;
    stopWatching?.();
    stopWatching = undefined;
  };
}

function followAccount(): () => void {
  let revision = -1;
  let account: string | null | undefined;
  let isStopped = false;
  const accept = (state: OnlookState): void => {
    if (isStopped || state.revision <= revision) return;
    revision = state.revision;
    const next = accountOf(state);
    if (next === account) return;
    account = next;
    if (next === null) hideAgentAccess();
    else void loadAgentAccess();
  };
  const stop = studio().onOnlookState(accept);
  void studio().onlookState().then(accept, ignoreRefusal('agent', 'read account for agent access'));
  return () => {
    isStopped = true;
    stop();
    hideAgentAccess();
  };
}

export function agentAppOf(kind: AgentAccessKind): AgentAppId | undefined {
  switch (kind) {
    case 'claude-code':
    case 'codex':
    case 'antigravity':
      return kind;
    case 'claude-ai':
      return 'claude-desktop';
    default:
      return undefined;
  }
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const YEAR = 365 * DAY;

export function lastUsedText(lastUsedAt: number | null, now: number): { key: StringKey; params?: StringParams } {
  if (lastUsedAt === null) return { key: 'account.agentAccess.lastUsed.never' };
  const elapsed = Math.max(0, now - lastUsedAt);
  if (elapsed < MINUTE) return { key: 'account.agentAccess.lastUsed.justNow' };
  if (elapsed < HOUR) return { key: 'account.agentAccess.lastUsed.minutes', params: { n: Math.floor(elapsed / MINUTE) } };
  if (elapsed < DAY) return { key: 'account.agentAccess.lastUsed.hours', params: { n: Math.floor(elapsed / HOUR) } };
  if (elapsed < WEEK) return { key: 'account.agentAccess.lastUsed.days', params: { n: Math.floor(elapsed / DAY) } };
  if (elapsed < YEAR) return { key: 'account.agentAccess.lastUsed.weeks', params: { n: Math.floor(elapsed / WEEK) } };
  return { key: 'account.agentAccess.lastUsed.years', params: { n: Math.floor(elapsed / YEAR) } };
}
