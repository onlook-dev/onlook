import { create } from 'zustand';
import type {
  AgentAppActivity,
  AgentAppFailure,
  AgentAppId,
  AgentAppRow,
  OutsideAgentClientKind,
  OutsideAgentSetupEntryPoint,
  OutsideAgentSetupError,
  OutsideAgentSetupStep,
} from '@studio/events';
import { studio } from '../bridge.js';
import { ignoreRefusal } from '../refusal.js';
import { useSettingsStore } from '../settings/store.js';

export type AgentAppStatus = 'installed' | 'connected' | 'working' | 'restart' | 'stale' | 'not-installed' | 'needs-node' | 'failed' | 'taken';
export type AgentAppAction = 'connect' | 'remove' | 'reconnect' | 'retry' | 'replace';
/** `live` is an agent connected right now; `done` is Onlook set up in the app, whether or not it is running. */
type AgentAppMarkTone = 'live' | 'done' | 'attention';

export interface AgentAppView {
  id: AgentAppId;
  status: AgentAppStatus;
  tone?: AgentAppMarkTone;
  action?: AgentAppAction;
  isBusy: boolean;
}

export interface AgentAppsState {
  rows: AgentAppRow[];
  connectionFile: string | undefined;
  isPrimed: boolean;
  openFrom: OutsideAgentSetupEntryPoint | null;
  busy: AgentAppId | null;
  failures: Partial<Record<AgentAppId, AgentAppFailure>>;
  /** Apps whose agent called a tool this launch. */
  reached: AgentAppId[];
  /** Apps whose agent reached Onlook's server this launch, by handshake or call, latest last. */
  arrived: AgentAppId[];
  /** Any agent called a tool this launch, one Onlook has no app for included. */
  hasAnyCalled: boolean;
  /** The app of the first call, when Onlook knows it. */
  firstCaller: AgentAppId | null;
  /** Apps connected from this launch's dialog, latest last. */
  connectedHere: AgentAppId[];
}

const INITIAL: AgentAppsState = { rows: [], connectionFile: undefined, isPrimed: false, openFrom: null, busy: null, failures: {}, reached: [], arrived: [], hasAnyCalled: false, firstCaller: null, connectedHere: [] };

export const useAgentAppsStore = create<AgentAppsState>(() => INITIAL);

const withLast = (list: readonly AgentAppId[], id: AgentAppId): AgentAppId[] => [...list.filter((item) => item !== id), id];

export function agentAppView(row: AgentAppRow, state: Pick<AgentAppsState, 'busy' | 'failures' | 'reached' | 'arrived' | 'connectedHere'>): AgentAppView {
  const base = { id: row.id, isBusy: state.busy === row.id };
  const failure = state.failures[row.id];
  if (failure === 'foreign' || row.entry === 'foreign') return { ...base, status: 'taken', tone: 'attention', action: 'replace' };
  if (row.entry === 'current' && !row.isInstalled) return { ...base, status: 'not-installed', tone: 'done', action: 'remove' };
  if (row.entry === 'current') {
    const isLive = state.arrived.includes(row.id);
    const status = state.reached.includes(row.id) ? 'working' : row.id === 'claude-desktop' && state.connectedHere.includes(row.id) && !isLive ? 'restart' : 'connected';
    return { ...base, status, tone: isLive ? 'live' : 'done', action: 'remove' };
  }
  if (failure === 'not-installed' || !row.isInstalled) return { ...base, status: 'not-installed', action: 'connect' };
  if (failure === 'needs-node' || row.blocker === 'needs-node') return { ...base, status: 'needs-node', tone: 'attention', action: 'connect' };
  if (failure !== undefined || row.entry === 'unreadable' || row.blocker === 'no-server') return { ...base, status: 'failed', tone: 'attention', action: 'retry' };
  if (row.entry === 'stale') return { ...base, status: 'stale', tone: 'attention', action: 'reconnect' };
  return { ...base, status: 'installed', action: 'connect' };
}

/** Apps Onlook is set up in, installed or not. */
export function setUpAgentApps(rows: readonly AgentAppRow[]): AgentAppId[] {
  return rows.filter((row) => row.entry === 'current').map((row) => row.id);
}

/** What Continue on the agents step and the "Try it" screen go by: an installed agent app Onlook is set up in. */
export function connectedAgentApps(state: Pick<AgentAppsState, 'rows' | 'connectedHere'>): AgentAppId[] {
  const current = setUpAgentApps(state.rows.filter((row) => row.isInstalled));
  return [...state.connectedHere.filter((id) => current.includes(id)).reverse(), ...current.filter((id) => !state.connectedHere.includes(id))];
}

/** An agent app is set up, or some agent has reached Onlook: what lets the agents step continue without a subscription. */
export function hasAgentApp(state: Pick<AgentAppsState, 'rows' | 'connectedHere' | 'arrived' | 'hasAnyCalled'>): boolean {
  return connectedAgentApps(state).length > 0 || state.arrived.length > 0 || state.hasAnyCalled;
}

/** "Ask your agent" stands in for the first project only with an agent app and no subscription. */
export function showsAskYourAgent(facts: { isOn: boolean; hasSubscription: boolean } & Pick<AgentAppsState, 'rows' | 'connectedHere' | 'arrived' | 'hasAnyCalled'>): boolean {
  return facts.isOn && !facts.hasSubscription && hasAgentApp(facts);
}

function telemetryClient(id: AgentAppId): OutsideAgentClientKind {
  return id === 'antigravity' ? 'gemini' : id;
}

function errorClass(failure: AgentAppFailure): OutsideAgentSetupError {
  return failure === 'not-installed' ? 'not_installed' : failure === 'unreadable' ? 'unreadable_config' : failure === 'permission' ? 'permission' : 'other';
}

export function reportSetupStep(step: OutsideAgentSetupStep, extra: { id?: AgentAppId; failure?: AgentAppFailure } = {}): void {
  const entryPoint = useAgentAppsStore.getState().openFrom;
  if (entryPoint === null) return;
  studio().telemetryEvent({
    event: 'outside_agent_setup_step',
    properties: {
      step,
      entry_point: entryPoint,
      ...(extra.id === undefined ? {} : { client_kind: telemetryClient(extra.id) }),
      ...(extra.failure === undefined ? {} : { error_class: errorClass(extra.failure) }),
    },
  });
}

let changes = 0;
let lastRefresh = 0;
const settledAt = new Map<AgentAppId, number>();

/** A list read before a connect or remove settled keeps that row as the connect left it; an older list never lands over a newer one. */
export async function refreshAgentApps(): Promise<void> {
  const startedAt = ++changes;
  try {
    const snapshot = await studio().agentAppsList();
    if (startedAt < lastRefresh) return;
    lastRefresh = startedAt;
    useAgentAppsStore.setState((state) => ({
      rows: snapshot.rows.map((row) => ((settledAt.get(row.id) ?? 0) > startedAt ? state.rows.find((item) => item.id === row.id) ?? row : row)),
      connectionFile: snapshot.connectionFile,
      isPrimed: true,
    }));
  } catch {
    useAgentAppsStore.setState({ isPrimed: true });
  }
}

function settle(id: AgentAppId, row: AgentAppRow, failure: AgentAppFailure | undefined): void {
  settledAt.set(id, ++changes);
  useAgentAppsStore.setState((state) => {
    const failures = { ...state.failures };
    if (failure === undefined) delete failures[id];
    else failures[id] = failure;
    return { busy: null, failures, rows: state.rows.map((item) => (item.id === id ? row : item)) };
  });
}

/** Someone who connected an app, in onboarding or anywhere else, has no use for the Projects screen's card offering it. */
function resolveProjectsCard(): void {
  const settings = useSettingsStore.getState();
  if (settings.agentSetupCardResolved || settings.isAgentSetupResolvedInSession) return;
  void settings.resolveAgentSetupCard().catch(ignoreRefusal('agent', 'agent setup card resolve'));
}

export async function connectAgentApp(id: AgentAppId, options: { replace?: boolean } = {}): Promise<void> {
  if (useAgentAppsStore.getState().busy !== null) return;
  useAgentAppsStore.setState({ busy: id });
  reportSetupStep('client_chosen', { id });
  try {
    const result = await studio().agentAppsConnect({ id, ...(options.replace === true ? { replace: true } : {}) });
    settle(id, result.row, result.ok ? undefined : result.failure);
    if (result.ok) {
      useAgentAppsStore.setState((state) => ({ connectedHere: withLast(state.connectedHere, id) }));
      reportSetupStep('config_written', { id });
      resolveProjectsCard();
    } else {
      reportSetupStep('config_failed', { id, failure: result.failure });
    }
  } catch {
    useAgentAppsStore.setState((state) => ({ busy: null, failures: { ...state.failures, [id]: 'not-kept' } }));
    reportSetupStep('config_failed', { id, failure: 'not-kept' });
  }
}

export async function removeAgentApp(id: AgentAppId): Promise<void> {
  if (useAgentAppsStore.getState().busy !== null) return;
  useAgentAppsStore.setState({ busy: id });
  try {
    const result = await studio().agentAppsRemove(id);
    settle(id, result.row, result.ok ? undefined : result.failure);
    if (result.ok) useAgentAppsStore.setState((state) => ({ connectedHere: state.connectedHere.filter((item) => item !== id), reached: state.reached.filter((item) => item !== id) }));
  } catch {
    useAgentAppsStore.setState((state) => ({ busy: null, failures: { ...state.failures, [id]: 'not-kept' } }));
  }
}

/** The one door into setup, for onboarding, Settings and the Projects screen. */
export function openAgentSetup({ entryPoint }: { entryPoint: OutsideAgentSetupEntryPoint }): void {
  useAgentAppsStore.setState({ openFrom: entryPoint, failures: {} });
  reportSetupStep('opened');
  void refreshAgentApps();
}

export function closeAgentSetup(): void {
  reportSetupStep('closed');
  useAgentAppsStore.setState({ openFrom: null });
}

function noteAgentAppActivity(activity: AgentAppActivity): void {
  const { id, what } = activity;
  if (what === 'called') useAgentAppsStore.setState((state) => (state.hasAnyCalled ? {} : { hasAnyCalled: true, firstCaller: id }));
  if (id === null) return;
  const isNew = !useAgentAppsStore.getState().arrived.includes(id);
  useAgentAppsStore.setState((state) => ({ arrived: withLast(state.arrived, id), ...(what === 'called' ? { reached: withLast(state.reached, id) } : {}) }));
  if (isNew) reportSetupStep('connected', { id });
}

export function subscribeToAgentAppActivity(): () => void {
  return studio().onAgentAppActivity(noteAgentAppActivity);
}
