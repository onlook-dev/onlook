import { create } from 'zustand';
import type {
  AgentAppActivity,
  AgentAppFailure,
  AgentAppId,
  AgentAppResult,
  AgentAppRow,
  AgentAppSignIn,
  AgentAppSignInEnd,
  AgentSignIn,
  LocalAgentServerFailure,
  OutsideAgentAppShown,
  OutsideAgentClientKind,
  OutsideAgentSetupEntryPoint,
  OutsideAgentSetupError,
  OutsideAgentSetupStep,
} from '@studio/events';
import { studio } from '../bridge.js';
import { flagEnabled } from '../flags/store.js';
import { ignoreRefusal } from '../refusal.js';
import { useSettingsStore } from '../settings/store.js';
import { agentAccessAnswered, agentAppOf, loadAgentAccess, revokeAgentAccess, useAgentAccessStore, type AgentAccessState } from './agentAccess.js';

/** `unchecked`: nothing has said yet whether the app is signed in, so its row carries its name alone. */
export type AgentAppStatus = 'installed' | 'checking' | 'unchecked' | 'connected' | 'working' | 'signed-out' | 'signing-in' | 'sign-in-failed' | 'stale' | 'not-installed' | 'leftover' | 'no-server' | 'failed' | 'taken' | 'access-kept' | 'scope-conflict';
export type AgentAppAction = 'connect' | 'remove' | 'reconnect' | 'retry' | 'replace' | 'sign-in' | 'sign-in-again' | 'get' | 'copy-prompt' | 'help';
type AgentAppMarkTone = 'live' | 'done' | 'attention';

export interface AgentAppView {
  id: AgentAppId;
  status: AgentAppStatus;
  tone?: AgentAppMarkTone;
  action?: AgentAppAction;
  secondary?: AgentAppAction;
  isBusy: boolean;
  /** The row's prompt was copied a moment ago. */
  isCopied?: true;
}

export interface AgentAppsState {
  rows: AgentAppRow[];
  connectionFile: string | undefined;
  hostedUrl: string | undefined;
  /** The local server's address, with no token in it; undefined while it isn't listening. */
  localUrl: string | undefined;
  /** The apps the local server approved on this computer. */
  localSignIns: AgentSignIn[];
  /** Approvals with a Remove running. */
  removingSignIns: string[];
  localServerFailure?: LocalAgentServerFailure | undefined;
  isPrimed: boolean;
  /** Where the setup showing now was reached from; telemetry's entry point, and null while no setup surface shows. */
  entryPoint: OutsideAgentSetupEntryPoint | null;
  /** Apps with a change running or waiting its turn. */
  busy: AgentAppId[];
  /** Apps whose Connect left the sign-in it started running; Onlook answers that sign-in itself, so the row reads as still connecting. */
  connecting: AgentAppId[];
  /** Which of a busy row's buttons started its change, so the spinner lands on the one pressed; absent for the main one. */
  pressed: Partial<Record<AgentAppId, 'secondary'>>;
  /** Grants with a sign-out running or waiting its turn, by client id. */
  signingOut: string[];
  failures: Partial<Record<AgentAppId, AgentAppFailure>>;
  /** Absent until the app's check answers. */
  signIns: Partial<Record<AgentAppId, AgentAppSignIn>>;
  /** One entry per check still running, so an app checked twice at once is listed twice. */
  checking: AgentAppId[];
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
  /** Claude chat's connector lives in the person's Claude account, so its grant to their Onlook account is what says it is signed in; `checking` while the account's list is first read, `unknown` when there is none to read. */
  claudeChatGrant: 'granted' | 'none' | 'checking' | 'unknown';
  isClaudeChatRevokeFailed: boolean;
  /** The app whose row's prompt was copied a moment ago. */
  copied: AgentAppId | null;
}

const INITIAL: AgentAppsState = { rows: [], connectionFile: undefined, hostedUrl: undefined, localUrl: undefined, localSignIns: [], removingSignIns: [], isPrimed: false, entryPoint: null, busy: [], connecting: [], pressed: {}, signingOut: [], failures: {}, signIns: {}, checking: [], reached: [], arrived: [], hasAnyCalled: false, firstCaller: null, connectedHere: [], claudeChatGrant: 'unknown', isClaudeChatRevokeFailed: false, copied: null };

export const useAgentAppsStore = create<AgentAppsState>(() => INITIAL);

const without = (list: readonly AgentAppId[], id: AgentAppId): AgentAppId[] => list.filter((item) => item !== id);
const withoutOne = (list: readonly AgentAppId[], id: AgentAppId): AgentAppId[] => list.filter((_, at) => at !== list.indexOf(id));
const withLast = (list: readonly AgentAppId[], id: AgentAppId): AgentAppId[] => [...without(list, id), id];

type SignInFacts = Pick<AgentAppsState, 'signIns'> & Partial<Pick<AgentAppsState, 'claudeChatGrant'>>;

const isAccountGranted = (row: AgentAppRow, facts: SignInFacts): boolean => row.id === 'claude-desktop' && facts.claudeChatGrant === 'granted';

/** A loaded list without Claude chat's grant outranks this computer's record of having heard it: the grant was revoked here or on another computer. */
function signInOf(row: AgentAppRow, facts: SignInFacts): AgentAppSignIn | undefined {
  const signIn = facts.signIns[row.id];
  return row.id === 'claude-desktop' && facts.claudeChatGrant === 'none' && signIn === 'signed-in' ? 'signed-out' : signIn;
}

const isSignedIn = (row: AgentAppRow, facts: SignInFacts): boolean => (row.entry === 'current' && signInOf(row, facts) === 'signed-in') || isAccountGranted(row, facts);

/** A row set up but not signed in: Sign in where Onlook can start one, else the setup help, and Remove to undo the setup. */
function signInActions(row: AgentAppRow, signIn: 'sign-in' | 'sign-in-again'): Pick<AgentAppView, 'action' | 'secondary'> {
  return { action: row.canSignIn === false ? 'help' : signIn, secondary: 'remove' };
}

/** Claude Code's own /mcp is the surer way after its sign-in failed once; ChatGPT Codex's is another browser sign-in. */
const failedSignInAction = (row: AgentAppRow): AgentAppAction => (row.id === 'claude-code' || row.canSignIn === false ? 'help' : 'sign-in-again');

/** The prompt adds the local server, so only a local app's row whose server Onlook couldn't add offers it. */
const offersPrompt = (row: AgentAppRow): boolean => isLocalApp(row.id) && row.entry !== 'stale';

/** Claude Code and Codex reach Onlook's local server; Claude chat, and an Antigravity set up before, its hosted one. */
export const isLocalApp = (id: AgentAppId): boolean => id === 'claude-code' || id === 'codex';

export type AgentAppPlace = 'local' | 'cloud';

export const placeOf = (id: AgentAppId): AgentAppPlace => (isLocalApp(id) ? 'local' : 'cloud');

/** An app Onlook no longer sets up shows only while its entry is there to remove. */
const isOffered = (row: Pick<AgentAppRow, 'canConnect' | 'entry'>): boolean => row.canConnect !== false || row.entry === 'current' || row.entry === 'stale';

/** The rows a setup surface shows: the hosted server's apps only while hosted MCP is on. */
export function shownAgentApps<T extends Pick<AgentAppRow, 'id' | 'canConnect' | 'entry'>>(rows: readonly T[], isCloudOn: boolean): T[] {
  return rows.filter((row) => (isCloudOn || isLocalApp(row.id)) && isOffered(row));
}

/** A row Onlook can't connect offers Remove alone, reading connected while it is and leftover otherwise. */
export function agentAppView(row: AgentAppRow, state: Parameters<typeof viewOf>[1]): AgentAppView {
  const view = viewOf(row, state);
  if (row.canConnect !== false) return view;
  const isConnected = view.status === 'connected' || view.status === 'working';
  return { id: view.id, isBusy: view.isBusy, status: isConnected || view.status === 'unchecked' ? view.status : 'leftover', ...(isConnected && view.tone !== undefined ? { tone: view.tone } : {}), action: 'remove' };
}

/** Claude chat's check is the account's list being read; the others' is their own CLI answering. */
const isBeingChecked = (row: AgentAppRow, state: Partial<Pick<AgentAppsState, 'checking' | 'claudeChatGrant'>>): boolean =>
  row.id === 'claude-desktop' ? state.claudeChatGrant === 'checking' : isLocalApp(row.id) && state.checking?.includes(row.id) === true;

function viewOf(row: AgentAppRow, state: Pick<AgentAppsState, 'busy' | 'failures' | 'signIns' | 'reached' | 'arrived'> & Partial<Pick<AgentAppsState, 'connecting' | 'checking' | 'claudeChatGrant' | 'isClaudeChatRevokeFailed' | 'copied'>>): AgentAppView {
  const base = { id: row.id, isBusy: state.busy.includes(row.id), ...(state.copied === row.id ? { isCopied: true as const } : {}) };
  const failure = state.failures[row.id];
  const signedIn = isSignedIn(row, state);
  const signIn = signInOf(row, state);
  if (!row.isInstalled) return (row.entry === 'current' || row.entry === 'stale') && row.canRemove !== false ? { ...base, status: 'leftover', action: 'remove' } : { ...base, status: 'not-installed', action: 'get' };
  if (failure === 'scope-conflict') return { ...base, status: 'scope-conflict', tone: 'attention', action: row.entry === 'foreign' ? 'replace' : 'retry', ...(row.entry === 'current' || row.entry === 'stale' ? { secondary: 'remove' as const } : {}) };
  if (failure === 'foreign' || row.entry === 'foreign') return { ...base, status: 'taken', tone: 'attention', action: 'replace' };
  if (isAccountGranted(row, state) && state.isClaudeChatRevokeFailed === true) return { ...base, status: 'access-kept', tone: 'attention', action: 'remove' };
  if (isAccountGranted(row, state)) return { ...base, status: state.reached.includes(row.id) ? 'working' : 'connected', tone: state.arrived.includes(row.id) ? 'live' : 'done', action: 'remove' };
  if (row.entry === 'current' && failure === 'sign-in' && !signedIn && signIn !== 'pending') return { ...base, status: 'sign-in-failed', tone: 'attention', action: failedSignInAction(row), secondary: 'remove' };
  if (row.entry === 'current' && signIn === 'signed-out') return { ...base, status: 'signed-out', tone: 'attention', ...signInActions(row, 'sign-in') };
  if (row.entry === 'current' && state.connecting?.includes(row.id) === true && signIn !== 'signed-in' && signIn !== 'signed-out') return { ...base, status: 'signing-in', action: 'connect', isBusy: true };
  if (row.entry === 'current' && signIn === 'pending') return { ...base, status: 'signing-in', ...signInActions(row, 'sign-in-again') };
  if (row.entry === 'current') {
    const tone = state.arrived.includes(row.id) ? 'live' as const : signedIn ? 'done' as const : undefined;
    if (tone === undefined) return { ...base, status: isBeingChecked(row, state) ? 'checking' : 'unchecked', action: 'remove' };
    return { ...base, status: state.reached.includes(row.id) ? 'working' : 'connected', tone, action: 'remove' };
  }
  if (row.id === 'claude-desktop' && state.claudeChatGrant === 'checking' && !base.isBusy) return { ...base, status: 'checking' };
  const removable = row.entry === 'stale' ? { secondary: 'remove' as const } : {};
  if (failure === 'not-installed') return { ...base, status: 'not-installed', action: 'get' };
  if (failure === 'no-server' || row.blocker === 'no-server') return { ...base, status: 'no-server', ...(row.entry === 'stale' ? { action: 'remove' as const } : {}) };
  if (failure !== undefined || row.entry === 'unreadable') return { ...base, status: 'failed', tone: 'attention', action: 'retry', ...removable, ...(offersPrompt(row) ? { secondary: 'copy-prompt' as const } : {}) };
  if (row.entry === 'stale') return { ...base, status: 'stale', tone: 'attention', action: 'reconnect', ...removable };
  return { ...base, status: 'installed', action: 'connect' };
}

/** Only the apps a setup surface shows count: a Claude chat grant left from before is not set up while hosted MCP is off. */
export function setUpAgentApps(state: Pick<AgentAppsState, 'rows'> & SignInFacts & { isCloudOn: boolean }): AgentAppId[] {
  return shownAgentApps(state.rows, state.isCloudOn).filter((row) => isSignedIn(row, state)).map((row) => row.id);
}

export function connectedAgentApps(state: Pick<AgentAppsState, 'rows' | 'connectedHere'> & SignInFacts & { isCloudOn: boolean }): AgentAppId[] {
  const current = setUpAgentApps({ ...state, rows: state.rows.filter((row) => row.isInstalled) });
  return [...state.connectedHere.filter((id) => current.includes(id)).reverse(), ...current.filter((id) => !state.connectedHere.includes(id))];
}

/** An agent app is set up, or some agent has reached Onlook: what lets the agents step continue without a subscription. */
export function hasAgentApp(state: Pick<AgentAppsState, 'rows' | 'connectedHere' | 'arrived' | 'hasAnyCalled'> & SignInFacts & { isCloudOn: boolean }): boolean {
  return connectedAgentApps(state).length > 0 || state.arrived.length > 0 || state.hasAnyCalled;
}

/** "Ask your agent" stands in for the first project only with an agent app and no subscription. */
export function showsAskYourAgent(facts: { hasSubscription: boolean; isCloudOn: boolean } & Pick<AgentAppsState, 'rows' | 'connectedHere' | 'arrived' | 'hasAnyCalled'> & SignInFacts): boolean {
  return !facts.hasSubscription && hasAgentApp(facts);
}

function telemetryClient(id: AgentAppId): OutsideAgentClientKind {
  return id === 'antigravity' ? 'gemini' : id;
}

function errorClass(failure: AgentAppFailure): OutsideAgentSetupError {
  return failure === 'not-installed' ? 'not_installed' : failure === 'unreadable' ? 'unreadable_config' : failure === 'permission' ? 'permission' : 'other';
}

let copiedTimer: ReturnType<typeof setTimeout> | undefined;

/** A row's prompt reads as copied for `forMs`, then as it was. */
export function noteCopied(id: AgentAppId, forMs: number): void {
  clearTimeout(copiedTimer);
  useAgentAppsStore.setState({ copied: id });
  reportSetupStep('prompt_copied', { id });
  copiedTimer = setTimeout(() => {
    if (useAgentAppsStore.getState().copied === id) useAgentAppsStore.setState({ copied: null });
  }, forMs);
}

const SHOWN_AS: Record<AgentAppStatus, OutsideAgentAppShown> = {
  installed: 'installed',
  checking: 'unknown',
  unchecked: 'unknown',
  connected: 'connected',
  working: 'connected',
  'signed-out': 'needs_sign_in',
  'signing-in': 'needs_sign_in',
  'sign-in-failed': 'needs_sign_in',
  'not-installed': 'not_installed',
  'no-server': 'no_server',
  stale: 'needs_attention',
  leftover: 'needs_attention',
  failed: 'needs_attention',
  taken: 'needs_attention',
  'access-kept': 'needs_attention',
  'scope-conflict': 'needs_attention',
};

function agentAppShown(id: AgentAppId, state: AgentAppsState, isCloudOn: boolean): OutsideAgentAppShown {
  const row = state.rows.find((item) => item.id === id);
  if (row === undefined) return 'unknown';
  if (shownAgentApps([row], isCloudOn).length === 0) return 'not_listed';
  return SHOWN_AS[agentAppView(row, state).status];
}

const ACCOUNT_SAYS: readonly OutsideAgentAppShown[] = ['installed', 'needs_sign_in', 'connected'];

/** The row may still show what the account last said; telemetry waits for what it says now. */
function sendAppsShown(entryPoint: OutsideAgentSetupEntryPoint, hasAccountAnswered: boolean): void {
  const state = useAgentAppsStore.getState();
  const claudeChat = agentAppShown('claude-desktop', state, flagEnabled('cloudMcp'));
  const isCloudOn = flagEnabled('cloudMcp');
  studio().telemetryEvent({
    event: 'outside_agent_setup_apps_shown',
    properties: {
      entry_point: entryPoint,
      ...(state.connectionFile === undefined ? {} : { has_local_server: state.localUrl !== undefined }),
      claude_code: agentAppShown('claude-code', state, isCloudOn),
      codex: agentAppShown('codex', state, isCloudOn),
      claude_desktop: !hasAccountAnswered && ACCOUNT_SAYS.includes(claudeChat) ? 'unknown' : claudeChat,
      antigravity: agentAppShown('antigravity', state, isCloudOn),
    },
  });
}

/** `from`: where the press was, for a step that can land after its surface has gone. */
type SetupStepExtra = { id?: AgentAppId; failure?: AgentAppFailure; error?: OutsideAgentSetupError; from?: OutsideAgentSetupEntryPoint | null };

/** How long an app's steps still belong to the setup the person started, once setup is off the screen. */
const SETUP_LASTS_MS = 60 * 60_000;

interface StartedSetup {
  from: OutsideAgentSetupEntryPoint;
  until: number;
  /** Started by the prompt for any app, which sets up one of those it could be. */
  isFromPrompt: boolean;
}

const started = new Map<AgentAppId, StartedSetup>();

function noteStarted(id: AgentAppId, isFromPrompt = false): void {
  const { entryPoint } = useAgentAppsStore.getState();
  if (entryPoint !== null) started.set(id, { from: entryPoint, until: Date.now() + SETUP_LASTS_MS, isFromPrompt });
}

function startedFrom(id: AgentAppId | undefined): OutsideAgentSetupEntryPoint | undefined {
  const setup = id === undefined ? undefined : started.get(id);
  return setup !== undefined && Date.now() < setup.until ? setup.from : undefined;
}

/** The prompt can set up any app with no entry yet, but not Claude chat, which takes no local server. */
function notePromptStarted(): void {
  const state = useAgentAppsStore.getState();
  for (const row of state.rows) {
    if (row.id !== 'claude-desktop' && row.entry === 'none' && !state.arrived.includes(row.id)) noteStarted(row.id, true);
  }
}

function endStarted(id: AgentAppId): void {
  const isFromPrompt = started.get(id)?.isFromPrompt === true;
  started.delete(id);
  if (!isFromPrompt) return;
  for (const [other, setup] of started) if (setup.isFromPrompt) started.delete(other);
}

/** A step that lands after its surface has gone reports from where the setup started. */
export function reportSetupStep(step: OutsideAgentSetupStep, extra: SetupStepExtra = {}): void {
  if (step === 'prompt_copied') {
    if (extra.id === undefined) notePromptStarted();
    else noteStarted(extra.id);
  }
  const entryPoint = useAgentAppsStore.getState().entryPoint ?? extra.from ?? startedFrom(extra.id);
  if (entryPoint !== undefined) sendSetupStep(entryPoint, step, extra);
  if (step === 'connected' && extra.id !== undefined) endStarted(extra.id);
}

function sendSetupStep(entryPoint: OutsideAgentSetupEntryPoint, step: OutsideAgentSetupStep, extra: SetupStepExtra = {}): void {
  const error = extra.error ?? (extra.failure === undefined ? undefined : errorClass(extra.failure));
  studio().telemetryEvent({
    event: 'outside_agent_setup_step',
    properties: {
      step,
      entry_point: entryPoint,
      ...(extra.id === undefined ? {} : { client_kind: telemetryClient(extra.id) }),
      ...(error === undefined ? {} : { error_class: error }),
    },
  });
}

/** A check that throws leaves the last answer standing. */
async function checkAgentApp(id: AgentAppId): Promise<void> {
  useAgentAppsStore.setState((state) => ({ checking: [...state.checking, id] }));
  try {
    const signIn = await studio().agentAppsCheck(id);
    useAgentAppsStore.setState((state) => ({ signIns: { ...state.signIns, [id]: signIn }, ...(signIn === 'pending' ? {} : { connecting: without(state.connecting, id) }) }));
  } catch {
    useAgentAppsStore.setState((state) => ({ connecting: without(state.connecting, id) }));
  } finally {
    useAgentAppsStore.setState((state) => ({ checking: withoutOne(state.checking, id) }));
  }
}

let changes = 0;
let lastRefresh = 0;
const settledAt = new Map<AgentAppId, number>();
const signInFailedAt = new Map<AgentAppId, number>();

function claudeChatGrantOf(access: Pick<AgentAccessState, 'phase' | 'grants'>): AgentAppsState['claudeChatGrant'] {
  if (access.phase === 'loading') return 'checking';
  return access.phase !== 'ready' ? 'unknown' : access.grants.some((grant) => agentAppOf(grant.kind) === 'claude-desktop') ? 'granted' : 'none';
}

export function noteAccountGrants(access: Pick<AgentAccessState, 'phase' | 'grants'>): void {
  const claudeChatGrant = claudeChatGrantOf(access);
  if (useAgentAppsStore.getState().claudeChatGrant !== claudeChatGrant) useAgentAppsStore.setState({ claudeChatGrant, ...(claudeChatGrant === 'granted' ? {} : { isClaudeChatRevokeFailed: false }) });
}

/** A list read before a connect or remove settled keeps that row as the change left it. False when the read failed or a later read answered first. */
export async function listAgentApps(): Promise<boolean> {
  const startedAt = ++changes;
  try {
    const snapshot = await studio().agentAppsList();
    if (startedAt < lastRefresh) return false;
    lastRefresh = startedAt;
    useAgentAppsStore.setState((state) => {
      const rows = snapshot.rows.map((row) => {
        const previous = state.rows.find((item) => item.id === row.id);
        if ((settledAt.get(row.id) ?? 0) > startedAt) return previous ?? row;
        const folder = previous?.scopeConflictFolder;
        return folder !== undefined && previous?.entry === row.entry ? { ...row, scopeConflictFolder: folder } : row;
      });
      const current = rows.filter((row) => row.entry === 'current').map((row) => row.id);
      const signIns = Object.fromEntries(Object.entries(state.signIns).filter(([id]) => current.includes(id as AgentAppId)));
      return { rows, connectionFile: snapshot.connectionFile, hostedUrl: snapshot.hostedUrl, localUrl: snapshot.localUrl, localServerFailure: snapshot.localServerFailure, isPrimed: true, signIns, failures: failuresStillTrue(state.failures, state.rows, rows) };
    });
    return true;
  } catch {
    useAgentAppsStore.setState({ isPrimed: true });
    return false;
  }
}

/** A read that fails leaves the last list standing. */
export async function loadLocalSignIns(): Promise<void> {
  try {
    useAgentAppsStore.setState({ localSignIns: await studio().agentSignInsList() });
  } catch {
    return;
  }
}

/** Takes away an app's access to the local server; it signs in again only through the person's Approve. */
export async function removeLocalSignIn(clientId: string): Promise<void> {
  if (useAgentAppsStore.getState().removingSignIns.includes(clientId)) return;
  useAgentAppsStore.setState((state) => ({ removingSignIns: [...state.removingSignIns, clientId] }));
  try {
    await serially(() => studio().agentSignInsRevoke(clientId));
    reportSetupStep('removed');
  } catch {
    reportSetupStep('remove_failed');
  } finally {
    useAgentAppsStore.setState((state) => ({ removingSignIns: state.removingSignIns.filter((item) => item !== clientId) }));
    await loadLocalSignIns();
  }
}

/** The list alone, once: enough for Onlook MCP's address in the Manual setup prompt, without checking each app. */
export function primeAgentApps(): void {
  if (!useAgentAppsStore.getState().isPrimed) void listAgentApps();
}

export async function refreshAgentApps(): Promise<void> {
  void loadLocalSignIns();
  if (!(await listAgentApps())) return;
  const current = useAgentAppsStore.getState().rows.filter((row) => row.entry === 'current');
  await Promise.all(current.map((row) => checkAgentApp(row.id)));
}

/** A failure belongs to the row it was heard on: one whose entry has since changed drops it, and a sign-in's lasts only while the row is set up. */
function failuresStillTrue(failures: AgentAppsState['failures'], before: readonly AgentAppRow[], after: readonly AgentAppRow[]): AgentAppsState['failures'] {
  const kept = { ...failures };
  for (const row of after) {
    const was = before.find((item) => item.id === row.id);
    if ((was !== undefined && was.entry !== row.entry) || (kept[row.id] === 'sign-in' && row.entry !== 'current')) delete kept[row.id];
  }
  return kept;
}

/** A sign-in heard ending without signing in after the change started outlives that change's success. */
function settle(id: AgentAppId, row: AgentAppRow, failure: AgentAppFailure | undefined, startedAt: number): void {
  settledAt.set(id, ++changes);
  useAgentAppsStore.setState((state) => {
    const failures = { ...state.failures };
    const keepsSignIn = failure === undefined && row.entry === 'current' && failures[id] === 'sign-in' && (signInFailedAt.get(id) ?? -1) > startedAt;
    if (failure !== undefined) failures[id] = failure;
    else if (!keepsSignIn) delete failures[id];
    return { failures, rows: state.rows.map((item) => (item.id === id ? row : item)) };
  });
}

/** Someone who connected an app, in onboarding or anywhere else, has no use for the Projects screen's card offering it. */
function resolveProjectsCard(): void {
  const settings = useSettingsStore.getState();
  if (settings.agentSetupCardResolved || settings.isAgentSetupResolvedInSession) return;
  void settings.resolveAgentSetupCard().catch(ignoreRefusal('agent', 'agent setup card resolve'));
}

let line: Promise<unknown> = Promise.resolve();

const unpressed = (pressed: AgentAppsState['pressed'], id: AgentAppId): AgentAppsState['pressed'] => Object.fromEntries(Object.entries(pressed).filter(([key]) => key !== id));

/** Marks which of a row's buttons starts its next change; a main-button press clears a mark an earlier one left. */
export function notePress(id: AgentAppId, from: 'action' | 'secondary'): void {
  useAgentAppsStore.setState((state) => ({ pressed: from === 'secondary' ? { ...state.pressed, [id]: 'secondary' } : unpressed(state.pressed, id) }));
}

/** Changes run one at a time, since main keeps no lock around an app's records and the cloud revokes one grant at a time; a press on another row waits its turn. */
function serially<T>(work: () => Promise<T>): Promise<T> {
  const turn = line.then(work);
  line = turn.catch(() => undefined);
  return turn;
}

function inTurn<T>(id: AgentAppId, work: () => Promise<T>): Promise<T | undefined> {
  if (useAgentAppsStore.getState().busy.includes(id)) return Promise.resolve(undefined);
  surfaces.at(-1)?.reportApps();
  useAgentAppsStore.setState((state) => ({ busy: [...state.busy, id] }));
  return serially(work).finally(() => {
    useAgentAppsStore.setState((state) => ({ busy: state.busy.filter((item) => item !== id), pressed: unpressed(state.pressed, id) }));
  });
}

/** Signs one agent out of the account, on every computer it runs on; true once the cloud has revoked its grant. */
export async function signOutAgent(clientId: string): Promise<boolean> {
  if (useAgentAppsStore.getState().signingOut.includes(clientId)) return false;
  useAgentAppsStore.setState((state) => ({ signingOut: [...state.signingOut, clientId] }));
  try {
    return await serially(() => revokeAgentAccess(clientId));
  } finally {
    useAgentAppsStore.setState((state) => ({ signingOut: state.signingOut.filter((item) => item !== clientId) }));
  }
}

async function act(id: AgentAppId, call: () => Promise<AgentAppResult>): Promise<AgentAppResult> {
  const startedAt = changes;
  try {
    const result = await call();
    settle(id, result.row, result.ok ? undefined : result.failure, startedAt);
    return result;
  } catch {
    useAgentAppsStore.setState((state) => ({ failures: { ...state.failures, [id]: 'not-kept' } }));
    return { ok: false, failure: 'not-kept', row: useAgentAppsStore.getState().rows.find((row) => row.id === id) ?? { id, isInstalled: false, entry: 'none' } };
  }
}

export async function connectAgentApp(id: AgentAppId, options: { replace?: boolean } = {}): Promise<void> {
  if (!useAgentAppsStore.getState().busy.includes(id)) noteStarted(id);
  const result = await inTurn(id, async () => {
    reportSetupStep('client_chosen', { id });
    const answer = await act(id, () => studio().agentAppsConnect({ id, ...(options.replace === true ? { replace: true } : {}) }));
    if (answer.ok && answer.row.entry === 'current') useAgentAppsStore.setState((state) => ({ connecting: withLast(state.connecting, id) }));
    return answer;
  });
  if (result === undefined) return;
  if (!result.ok) {
    reportSetupStep('config_failed', { id, failure: result.failure });
    return;
  }
  useAgentAppsStore.setState((state) => ({ connectedHere: withLast(state.connectedHere, id) }));
  reportSetupStep('config_written', { id });
  resolveProjectsCard();
  await checkAgentApp(id);
}

/** A Sign in still answering; its sign-in can end before the answer arrives, and is reported after it. */
const signInsStarting = new Map<AgentAppId, Promise<void>>();

export async function signInAgentApp(id: AgentAppId): Promise<void> {
  if (useAgentAppsStore.getState().busy.includes(id)) return;
  noteStarted(id);
  let reported = (): void => {};
  const starting = new Promise<void>((resolve) => {
    reported = resolve;
  });
  signInsStarting.set(id, starting);
  try {
    const result = await inTurn(id, () => act(id, () => studio().agentAppsSignIn(id)));
    if (result === undefined) return;
    if (!result.ok) {
      reportSetupStep('sign_in_failed', { id, failure: result.failure });
      return;
    }
    reportSetupStep('sign_in_started', { id });
    reported();
    await checkAgentApp(id);
  } finally {
    reported();
    if (signInsStarting.get(id) === starting) signInsStarting.delete(id);
  }
}

async function revokeClaudeChatAccess(): Promise<boolean> {
  const grants = useAgentAccessStore.getState().grants.filter((grant) => agentAppOf(grant.kind) === 'claude-desktop');
  for (const grant of grants) {
    if (!(await revokeAgentAccess(grant.clientId))) return false;
  }
  return true;
}

/** Claude chat's access to the account is revoked before anything here changes, so a failed revoke leaves the row as it was. An account list that can't be read leaves a Claude chat heard here as it was too, since its grant may outlive the remove. */
async function revokeBeforeRemove(id: AgentAppId, from: SetupStepExtra['from']): Promise<'revoked' | 'none' | 'failed'> {
  if (id !== 'claude-desktop') return 'none';
  if (!['granted', 'none'].includes(useAgentAppsStore.getState().claudeChatGrant)) await loadAgentAccess();
  const grant = claudeChatGrantOf(useAgentAccessStore.getState());
  if (grant !== 'granted' && grant !== 'none' && useAgentAppsStore.getState().signIns['claude-desktop'] === 'signed-in') {
    reportSetupStep('remove_failed', { id, failure: 'not-kept', from });
    return 'failed';
  }
  if (grant !== 'granted') return 'none';
  useAgentAppsStore.setState({ isClaudeChatRevokeFailed: false });
  const isRevoked = await revokeClaudeChatAccess();
  useAgentAppsStore.setState(isRevoked ? { claudeChatGrant: 'none' } : { isClaudeChatRevokeFailed: true });
  if (!isRevoked) reportSetupStep('remove_failed', { id, failure: 'not-kept', from });
  return isRevoked ? 'revoked' : 'failed';
}

export async function removeAgentApp(id: AgentAppId): Promise<void> {
  const from = useAgentAppsStore.getState().entryPoint;
  const result = await inTurn(id, async () => {
    const revoke = await revokeBeforeRemove(id, from);
    if (revoke === 'failed') return undefined;
    return act(id, () => studio().agentAppsRemove({ id, ...(revoke === 'revoked' ? { wasRevoked: true as const } : {}) }));
  });
  if (result === undefined) return;
  if (!result.ok) {
    reportSetupStep('remove_failed', { id, failure: result.failure, from });
    await checkAgentApp(id);
    return;
  }
  reportSetupStep('removed', { id, from });
  started.delete(id);
  useAgentAppsStore.setState((state) => {
    const signIns = { ...state.signIns };
    delete signIns[id];
    return { signIns, connecting: without(state.connecting, id), connectedHere: state.connectedHere.filter((item) => item !== id), reached: state.reached.filter((item) => item !== id) };
  });
}

interface SetupSurface {
  entryPoint: OutsideAgentSetupEntryPoint;
  /** Once, at whichever comes first: the checks answer, the person presses a row, or setup goes. */
  reportApps: () => void;
}

let surfaces: SetupSurface[] = [];

/** A setup surface showed: the onboarding step, Settings' Agent apps, or Settings opened from the Projects screen's card. Settings can open over the onboarding step, so changes report from the newest surface still showing. */
export function enterAgentSetup(entryPoint: OutsideAgentSetupEntryPoint): () => void {
  let isReported = false;
  let hasAccountAnswered = !flagEnabled('cloudMcp');
  const reportApps = (): void => {
    if (isReported) return;
    isReported = true;
    sendAppsShown(entryPoint, hasAccountAnswered);
  };
  const surface = { entryPoint, reportApps };
  surfaces = [...surfaces, surface];
  useAgentAppsStore.setState({ entryPoint, ...(entryPoint === 'onboarding' ? { failures: {} } : {}) });
  reportSetupStep('opened');
  void refreshAgentApps().then(async () => {
    if (!hasAccountAnswered) hasAccountAnswered = await agentAccessAnswered();
    reportApps();
  });
  return () => {
    if (!surfaces.includes(surface)) return;
    surfaces = surfaces.filter((item) => item !== surface);
    reportApps();
    sendSetupStep(entryPoint, 'closed');
    useAgentAppsStore.setState({ entryPoint: surfaces.at(-1)?.entryPoint ?? null });
  };
}

function noteAgentAppActivity(activity: AgentAppActivity): void {
  const { id, what } = activity;
  if (what === 'called') useAgentAppsStore.setState((state) => (state.hasAnyCalled ? {} : { hasAnyCalled: true, firstCaller: id }));
  if (id === null) return;
  const isNew = !useAgentAppsStore.getState().arrived.includes(id);
  useAgentAppsStore.setState((state) => ({ arrived: withLast(state.arrived, id), ...(what === 'called' ? { reached: withLast(state.reached, id) } : {}) }));
  if (isNew) reportSetupStep('connected', { id });
  if (id === 'claude-desktop' && useAgentAppsStore.getState().claudeChatGrant === 'none') void loadAgentAccess();
  const { rows, signIns } = useAgentAppsStore.getState();
  if (what === 'called' && signIns[id] !== 'signed-in' && rows.some((row) => row.id === id && row.entry === 'current')) void checkAgentApp(id);
}

const waitingOnSignIn = (state: Pick<AgentAppsState, 'rows' | 'signIns'>): AgentAppRow[] => state.rows.filter((row) => row.entry === 'current' && row.id !== 'claude-desktop' && state.signIns[row.id] !== 'signed-in');

const RECHECK_GAP_MS = 10_000;
let isRechecking = false;
let lastRecheckAt = Number.NEGATIVE_INFINITY;

/** Claude chat is left to its first hosted call, which no CLI can see. While a setup surface shows an app that isn't installed, the whole list is read again, so an app installed meanwhile offers Connect, and the account's list is read again while it lacks Claude chat's grant. */
export async function refreshOnReturn(now = Date.now()): Promise<void> {
  const state = useAgentAppsStore.getState();
  if (!state.isPrimed || isRechecking || now - lastRecheckAt < RECHECK_GAP_MS) return;
  const relists = state.entryPoint !== null && state.rows.some((row) => !row.isInstalled);
  const rereadsGrants = state.entryPoint !== null && state.claudeChatGrant === 'none';
  if (waitingOnSignIn(state).length === 0 && !relists && !rereadsGrants) return;
  isRechecking = true;
  lastRecheckAt = now;
  try {
    if (relists) await listAgentApps();
    await Promise.all([...waitingOnSignIn(useAgentAppsStore.getState()).map((row) => checkAgentApp(row.id)), ...(rereadsGrants ? [loadAgentAccess()] : [])]);
  } finally {
    isRechecking = false;
  }
}

/** A sign-in that ended without signing in leaves its row saying so. */
export async function noteSignInEnded(end: AgentAppSignInEnd): Promise<void> {
  const { id, isSignedIn } = end;
  if (!useAgentAppsStore.getState().rows.some((row) => row.id === id && row.entry === 'current')) return;
  useAgentAppsStore.setState((state) => {
    const failures = { ...state.failures };
    if (isSignedIn) {
      if (failures[id] === 'sign-in') delete failures[id];
    } else failures[id] = 'sign-in';
    return { failures };
  });
  if (!end.isSignedIn) {
    signInFailedAt.set(id, ++changes);
    const error = end.cause === 'timed-out' ? 'sign_in_timed_out' : 'sign_in_exited';
    void (signInsStarting.get(id) ?? Promise.resolve()).then(() => reportSetupStep('sign_in_failed', { id, failure: 'sign-in', error }));
  }
  await checkAgentApp(id);
  useAgentAppsStore.setState((state) => ({ connecting: without(state.connecting, id) }));
}

function onFocus(): void {
  void refreshOnReturn();
}

export function subscribeToAgentApps(): () => void {
  const stop = studio().onAgentAppActivity(noteAgentAppActivity);
  const stopEnded = studio().onAgentAppSignInEnded((end) => void noteSignInEnded(end));
  const stopSignIns = studio().onAgentSignInsChanged(() => void loadLocalSignIns());
  noteAccountGrants(useAgentAccessStore.getState());
  const stopGrants = useAgentAccessStore.subscribe(noteAccountGrants);
  window.addEventListener('focus', onFocus);
  return () => {
    stop();
    stopEnded();
    stopSignIns();
    stopGrants();
    window.removeEventListener('focus', onFocus);
  };
}
