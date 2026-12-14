import { create } from 'zustand';
import type { AgentAccessGrant, AgentAccessKind, AgentAppId, OnlookState } from '@studio/events';
import type { StringKey, StringParams } from '@studio/i18n';
import { studio } from '../bridge.js';
import { ignoreRefusal } from '../refusal.js';

/** `hidden`: hosted MCP is off for this launch, or nobody is signed in. `loading`: nothing is known yet; a list already shown stays `ready` while it is read again. */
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
/** Whose list the store holds: null is nobody signed in, undefined not known. */
let account: string | null | undefined;
let answered: Promise<boolean> = Promise.resolve(false);

/** Settles once the read for whoever began watching last has ended: false when it failed, so any list shown is an earlier one. */
export const agentAccessAnswered = (): Promise<boolean> => answered;
/** Each revoked grant with the last read begun before its revoke ended; a later read that lists it means it was granted again. */
let revoked = new Map<string, number>();

/** True once this read's answer is the one the store holds. */
export async function loadAgentAccess(): Promise<boolean> {
  const load = ++loads;
  useAgentAccessStore.setState((state) => (state.phase === 'ready' ? {} : { phase: 'loading' }));
  try {
    const answer = await studio().agentAccessList();
    if (load !== loads) return false;
    useAgentAccessStore.setState(answer.status === 'ok'
      ? { phase: 'ready', grants: answer.grants.filter((grant) => (revoked.get(grant.clientId) ?? 0) < load), loadedAt: Date.now() }
      : { ...INITIAL });
    return true;
  } catch {
    if (load === loads && useAgentAccessStore.getState().phase !== 'ready') useAgentAccessStore.setState({ phase: 'failed', grants: [], revokeFailed: null });
    return false;
  }
}

export function hideAgentAccess(): void {
  loads += 1;
  session += 1;
  account = undefined;
  revoked = new Map();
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
    revoked.set(clientId, loads);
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

/** Every surface that shows the list watches, and the list is read once for all of them. Once none does it stays as last read, for the next to show until a newer one answers. */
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
  let hasHeard = false;
  let isStopped = false;
  let reading: Promise<boolean> | undefined;
  if (account === undefined && useAgentAccessStore.getState().phase === 'hidden') useAgentAccessStore.setState({ phase: 'loading' });
  const accept = (state: OnlookState): void => {
    if (isStopped || state.revision <= revision) return;
    revision = state.revision;
    const next = accountOf(state);
    if (next === account && hasHeard) return;
    hasHeard = true;
    if (next !== account && (next === null || account !== undefined)) hideAgentAccess();
    account = next;
    if (next !== null) reading = loadAgentAccess();
  };
  const stop = studio().onOnlookState(accept);
  answered = studio().onlookState().then(accept, (error: unknown) => {
    ignoreRefusal('agent', 'read account for agent access')(error);
    if (!isStopped && !hasHeard && useAgentAccessStore.getState().phase === 'loading') hideAgentAccess();
  }).then(() => reading ?? hasHeard);
  return () => {
    isStopped = true;
    stop();
    if (useAgentAccessStore.getState().phase === 'loading') hideAgentAccess();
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
