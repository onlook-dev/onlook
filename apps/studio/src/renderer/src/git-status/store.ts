import { create } from 'zustand';
import {
  GIT_PILL_SHIPPED_DEFAULTS,
  GITHUB_PROJECT_TOOL_NAME,
  STUDIO_TOOL_SERVER,
  type GitPillDefaults,
  type GitPillDefaultsPatch,
  type GitPillNoActionReason,
  type GitPillOutcome,
  type GithubProjectResult,
  type GithubProjectProgress,
  type GitPrFailure,
  type StudioEvent,
  type GitSnapshotRow,
  type GitStatusChange,
  type PenView,
  type RendererTelemetryEvent,
  type TabAssignment,
} from '@studio/events';
import { derivePillState, pillStateOf as derivePillStateOf } from '@studio/git-ui/derive';
import { ignoreRefusal } from '../refusal.js';
import { type GitPillState, type GitPillStateId } from '@studio/git-ui/state';
import type { GitDropdownOption } from '@studio/git-ui';
import { studio } from '../bridge.js';
import { classifyPrFailure, prFailureFor, prFailureMark, retiresPrFailure, type PrFailureMark } from './failure.js';
import { publishingContext, publishingRefusal, readPublishingResult, type PublishingRefusal } from './publishing.js';

export type GitPillAction = GitPillStateId | GitDropdownOption;

interface WorkingPress {
  clickedAt: number;
  action: GitPillAction;
  fromState: GitPillStateId;
}

type NativeWorkingEntry = WorkingPress & { route: 'native'; id: string } & (
  | { phase: 'running' | 'creating' }
  | { phase: 'answered'; result: GithubProjectResult; wasCreating: boolean }
  | { phase: 'measured'; row: GitSnapshotRow; wasCreating: boolean }
);

export type WorkingEntry = (WorkingPress & { route?: 'agent' }) | NativeWorkingEntry;

export function publishingAction(entry: WorkingEntry | undefined): GitPillAction | undefined {
  if (entry?.route !== 'native' || entry.action !== 'create-pr') return entry?.action;
  return entry.phase === 'creating' || ('wasCreating' in entry && entry.wasCreating) ? 'create-pr' : 'push';
}

/** A press main's pen is holding. `text` is what it was sent as, which is how the pill knows the pen is still its own press (ONL-2379). */
export interface HeldEntry {
  heldAt: number;
  action: GitPillAction;
  fromState: GitPillStateId;
  text: string;
}

interface GitStatusState {
  rows: Record<string, GitSnapshotRow>;
  defaults: GitPillDefaults;
  working: Record<string, WorkingEntry>;
  held: Record<string, HeldEntry>;
  failures: Record<string, GitPrFailure>;
  publishingRefusals: Record<string, PublishingRefusal>;
}

interface GitStatusStore extends GitStatusState {
  apply: (change: GitStatusChange) => void;
  applyAll: (rows: Record<string, GitSnapshotRow>) => void;
  click: (worktreePath: string, action: GitPillAction, text: string, pen?: PenView) => Promise<void>;
  startNative: (worktreePath: string, action: GitPillAction, id: string, fromState?: GitPillStateId) => boolean;
  advanceNative: (progress: GithubProjectProgress) => void;
  answerNative: (worktreePath: string, id: string, result: GithubProjectResult) => boolean;
  endNative: (worktreePath: string, id: string, outcome: 'cancelled' | GithubProjectResult) => boolean;
  setDefault: (patch: GitPillDefaultsPatch) => Promise<void>;
  applyDefaults: (defaults: GitPillDefaults) => void;
}

function without<T>(entries: Record<string, T>, worktreePath: string): Record<string, T> {
  if (!(worktreePath in entries)) return entries;
  const { [worktreePath]: _dropped, ...rest } = entries;
  return rest;
}

/**
 * The pill claims a queue only while the pen holds its own press alone: a join retires the claim,
 * because the words are then the designer's too, and a latched verdict means it waits on them (ONL-2379).
 */
export function queuedActionFor(held: HeldEntry | undefined, pen: PenView | undefined): GitPillAction | undefined {
  if (held === undefined || pen === undefined) return undefined;
  if (pen.verdict !== undefined || pen.text !== held.text) return undefined;
  // A press carries no attachment, so one in the pen is the designer's and a take-back would discard it.
  if (pen.attachments !== undefined) return undefined;
  return held.action;
}

/** A pick that sets no default leaves the held words and the state's own words different (ONL-2379). */
export function takeBackFor(held: HeldEntry | undefined, pen: PenView | undefined): HeldEntry | undefined {
  return queuedActionFor(held, pen) === undefined ? undefined : held;
}

function sendTelemetry(event: RendererTelemetryEvent): void {
  try {
    studio().telemetryEvent(event);
  } catch {
    // No telemetry door here (chrome bridge, tests) — the transition still lands.
  }
}

let openWorktree: string | undefined;
let preparingWorktree: string | undefined;
let shownStateId: string | undefined;
let defaultsGeneration = 0;
const prFailures = new WeakMap<WorkingEntry, GitPrFailure>();
const failureMarks = new Map<string, PrFailureMark>();
const prTools = new WeakMap<WorkingEntry, Map<string, string>>();
type AgentPublishingAttempt = { sessionId: string; toolCallId: string; action: 'create-pr' | 'push' | 'download-changes'; startedAt: number } & (
  | { phase: 'pending' | 'retired' }
  | { phase: 'answered'; result: GithubProjectResult | undefined }
);
const agentPublishing = new WeakMap<WorkingEntry, AgentPublishingAttempt>();
const reconcilingPrs = new Map<string, { entry: WorkingEntry; timer: ReturnType<typeof setTimeout> }>();
const queuedPrs = new Map<string, { entry: WorkingEntry; text: string }>();
const prPrompts = new WeakMap<WorkingEntry, string>();
const dispatchedPrs = new WeakSet<WorkingEntry>();

/** How long a settled Create PR waits for facts complete enough to say whether it worked. */
const RECONCILE_MS = 15_000;

/** The facts it was waiting on were retired, so the window starts again for the ones replacing them. */
function restartReconciliation(worktreePath: string): void {
  const pending = reconcilingPrs.get(worktreePath);
  if (pending === undefined) return;
  clearTimeout(pending.timer);
  pending.timer = setTimeout(() => finishReconciliation(worktreePath, true), RECONCILE_MS);
}

function finishReconciliation(worktreePath: string, report: boolean): void {
  const pending = reconcilingPrs.get(worktreePath);
  if (pending === undefined) return;
  clearTimeout(pending.timer);
  reconcilingPrs.delete(worktreePath);
  if (!report) return;
  const { rows, defaults } = useGitStatusStore.getState();
  const row = rows[worktreePath];
  // Retired facts can neither credit the press nor blame it, so it ends unjudged rather than reported as a pull request that was never created.
  const retired = row?.invalidated === true;
  const failure = retired ? undefined : row?.measurement.pr === undefined ? 'unknown' : undefined;
  failureMarks.delete(worktreePath);
  useGitStatusStore.setState((state) => ({ failures: failure === undefined ? without(state.failures, worktreePath) : { ...state.failures, [worktreePath]: failure } }));
  emitOutcome(worktreePath, pending.entry, row === undefined || retired ? pending.entry.fromState : derivePillState(row, defaults).id, failure === undefined && !retired ? 'advanced' : 'unchanged', failure);
}

function emitShownIfChanged(): void {
  if (openWorktree === undefined || openWorktree === preparingWorktree) return;
  const { rows, defaults } = useGitStatusStore.getState();
  const row = rows[openWorktree];
  if (row === undefined) return;
  const id = derivePillState(row, defaults).id;
  if (id === shownStateId) return;
  shownStateId = id;
  sendTelemetry({ event: 'git_pill_shown', properties: { worktreePath: openWorktree, state: id } });
}

/** The open worktree lives in the canvas store; Root feeds it in so this module never imports it. */
export function noteOpenWorktree(worktreePath: string | undefined): void {
  if (worktreePath === openWorktree) return;
  openWorktree = worktreePath;
  shownStateId = undefined;
  emitShownIfChanged();
}

export function noteGitStatusAssignment(assignment: TabAssignment): void {
  preparingWorktree = assignment.purpose === 'project' && assignment.restoring === true
    ? assignment.workspacePath
    : undefined;
  emitShownIfChanged();
}

let unwatchOpenWorktree: (() => void) | undefined;

export function watchOpenWorktree(
  subscribe: (listener: (path: string | undefined) => void) => () => void,
  current: string | undefined,
): void {
  noteOpenWorktree(current);
  unwatchOpenWorktree ??= subscribe(noteOpenWorktree);
}

function emitClicked(worktreePath: string, state: GitPillStateId, action: GitPillAction, route?: 'native'): void {
  sendTelemetry({ event: 'git_pill_clicked', properties: { worktreePath, state, action, ...(route === undefined ? {} : { route }) } });
}

function emitOutcome(worktreePath: string, entry: WorkingEntry, toState: GitPillStateId, outcome: GitPillOutcome, failure?: GitPrFailure): void {
  sendTelemetry({
    event: 'git_pill_outcome',
    properties: { worktreePath, from_state: entry.fromState, to_state: toState, outcome, duration_ms: Date.now() - entry.clickedAt, ...(entry.route === 'native' ? { route: 'native', action: entry.action } : {}), ...(failure === undefined ? {} : { failure_class: failure }) },
  });
}

function emitQueued(worktreePath: string, entry: HeldEntry): void {
  sendTelemetry({ event: 'git_pill_queued', properties: { worktreePath, state: entry.fromState, action: entry.action } });
}

function emitQueueEnd(worktreePath: string, entry: HeldEntry, outcome: GitPillOutcome): void {
  emitOutcome(worktreePath, { ...entry, clickedAt: entry.heldAt }, entry.fromState, outcome);
}

function isNewer(row: GitSnapshotRow, previous: GitSnapshotRow | undefined): boolean {
  return previous === undefined || Date.parse(row.measuredAt) > Date.parse(previous.measuredAt);
}

function settles(row: GitSnapshotRow, entry: { clickedAt: number } | undefined): boolean {
  return entry !== undefined && row.trigger === 'turn-end' && Date.parse(row.measuredAt) > entry.clickedAt;
}

function settlePublishing(worktreePath: string, entry: WorkingEntry, row: GitSnapshotRow, result: GithubProjectResult): void {
  const toState = row.invalidated ? entry.fromState : derivePillState(row, useGitStatusStore.getState().defaults).id;
  let outcome: GitPillOutcome;
  switch (result.code) {
    case 'cancelled': outcome = 'cancelled'; break;
    case 'no_changes': outcome = 'unchanged'; break;
    case 'created': case 'pushed': case 'pulled': case 'fetched':
      outcome = row.invalidated || row.stale ? 'unchanged' : 'advanced';
      break;
    default: outcome = 'refused';
  }
  emitOutcome(worktreePath, entry, toState, outcome);
}

/** The derivation lives in `@studio/git-ui` because the chrome view's process derives the same pill (ONL-2206). */
export function pillStateOf(row: GitSnapshotRow | undefined, defaults: GitPillDefaults, working: WorkingEntry | undefined): GitPillState {
  return derivePillStateOf(row, defaults, working !== undefined, working?.action);
}

const useGitStatusStore = create<GitStatusStore>()((set, get) => ({
  rows: {},
  defaults: GIT_PILL_SHIPPED_DEFAULTS,
  working: {},
  held: {},
  failures: {},
  publishingRefusals: {},

  startNative: (worktreePath, action, id, fromState) => {
    const state = get();
    if (state.working[worktreePath] !== undefined || state.held[worktreePath] !== undefined || queuedPrs.has(worktreePath) || reconcilingPrs.has(worktreePath)) return false;
    const entry: NativeWorkingEntry = { route: 'native', phase: 'running', id, clickedAt: Date.now(), action, fromState: fromState ?? derivePillState(state.rows[worktreePath], state.defaults).id };
    failureMarks.delete(worktreePath);
    set({ working: { ...state.working, [worktreePath]: entry }, failures: without(state.failures, worktreePath), publishingRefusals: without(state.publishingRefusals, worktreePath) });
    emitClicked(worktreePath, entry.fromState, action, 'native');
    return true;
  },

  advanceNative: ({ worktreePath, id, phase }) => {
    const entry = get().working[worktreePath];
    if (entry?.route !== 'native' || entry.id !== id || entry.action !== 'create-pr' || entry.phase !== 'running') return;
    set((state) => ({ working: { ...state.working, [worktreePath]: { ...entry, phase } } }));
  },

  answerNative: (worktreePath, id, result) => {
    const entry = get().working[worktreePath];
    if (entry?.route !== 'native' || entry.id !== id || entry.phase === 'answered') return false;
    set((state) => ({ working: { ...state.working, [worktreePath]: { ...entry, phase: 'answered' as const, wasCreating: publishingAction(entry) === 'create-pr', result } } }));
    const current = get().working[worktreePath];
    if (current?.route !== 'native' || current.id !== id) return false;
    if (entry.phase === 'measured') get().apply({ worktreePath, row: entry.row });
    return true;
  },

  endNative: (worktreePath, id, outcome) => {
    const entry = get().working[worktreePath];
    if (entry?.route !== 'native' || entry.id !== id) return false;
    set((state) => {
      const refusal = outcome === 'cancelled' ? undefined : publishingRefusal(outcome, state.rows[worktreePath], entry.action);
      return { working: without(state.working, worktreePath), ...(refusal === undefined ? {} : { publishingRefusals: { ...state.publishingRefusals, [worktreePath]: refusal } }) };
    });
    emitOutcome(worktreePath, entry, entry.fromState, outcome === 'cancelled' ? outcome : 'refused');
    return true;
  },

  apply: ({ worktreePath, row }) => {
    const native = get().working[worktreePath];
    if (native?.route === 'native') {
      const owned = row.trigger === 'turn-end' && row.requestIds?.includes(native.id) === true;
      const finished = owned && native.phase === 'answered';
      const previous = get().rows[worktreePath];
      set((state) => {
        const rows = previous !== undefined && isNewer(previous, row) ? state.rows : { ...state.rows, [worktreePath]: row };
        const working = finished ? without(state.working, worktreePath)
          : owned && (native.phase === 'running' || native.phase === 'creating') ? { ...state.working, [worktreePath]: { ...native, phase: 'measured' as const, wasCreating: native.phase === 'creating', row } } : state.working;
        const refusal = owned && native.phase === 'answered' && rows[worktreePath] === row && !row.invalidated
          ? publishingRefusal(native.result, row, native.action) : undefined;
        if (rows === state.rows && working === state.working && refusal === undefined) return state;
        return { rows, working, ...(refusal === undefined ? {} : { publishingRefusals: { ...state.publishingRefusals, [worktreePath]: refusal } }) };
      });
      if (finished && native.phase === 'answered') settlePublishing(worktreePath, native, row, native.result);
      if (worktreePath === openWorktree) emitShownIfChanged();
      return;
    }
    const previous = get().rows[worktreePath];
    const refusal = get().publishingRefusals[worktreePath];
    if ((refusal !== undefined || (native !== undefined && agentPublishing.has(native))) && previous !== undefined && isNewer(previous, row)) return;
    if (refusal !== undefined && refusal.context !== publishingContext(row)) {
      set((state) => ({ publishingRefusals: without(state.publishingRefusals, worktreePath) }));
    }
    if (row.invalidated) {
      // A press the agent already accepted keeps running, so its tracking outlives the facts it was pressed against: dropping it would let the pill offer the same press again (ONL-3371).
      const entry = get().working[worktreePath] ?? reconcilingPrs.get(worktreePath)?.entry;
      const attempt = entry === undefined ? undefined : agentPublishing.get(entry);
      if (entry !== undefined && attempt !== undefined) agentPublishing.set(entry, { ...attempt, phase: 'retired' });
      // The turn that carried the press still ends it, whatever became of the facts, or nothing ever would.
      const ended = settles(row, attempt === undefined ? entry : { clickedAt: attempt.startedAt });
      const waiting = get().held[worktreePath];
      const ranOut = waiting !== undefined && settles(row, { clickedAt: waiting.heldAt });
      if (ended) finishReconciliation(worktreePath, false);
      else restartReconciliation(worktreePath);
      failureMarks.delete(worktreePath);
      set((state) => ({
        rows: { ...state.rows, [worktreePath]: row },
        working: ended ? without(state.working, worktreePath) : state.working,
        held: ranOut ? without(state.held, worktreePath) : state.held,
        failures: without(state.failures, worktreePath),
      }));
      if (ended && entry !== undefined) emitOutcome(worktreePath, entry, entry.fromState, 'unchanged');
      if (worktreePath === openWorktree) emitShownIfChanged();
      return;
    }
    const { working, held, defaults } = get();
    const entry = working[worktreePath] ?? reconcilingPrs.get(worktreePath)?.entry;
    const attempt = entry === undefined ? undefined : agentPublishing.get(entry);
    const finished = attempt !== undefined ? settles(row, { clickedAt: attempt.startedAt })
      : settles(row, entry) || (entry !== undefined && reconcilingPrs.has(worktreePath) && Date.parse(row.measuredAt) > entry.clickedAt);
    const awaitingFacts = finished && attempt === undefined && entry?.action === 'create-pr' && (row.stale || row.measurement.partial) && prFailures.get(entry) === undefined;
    if (awaitingFacts && !reconcilingPrs.has(worktreePath)) {
      reconcilingPrs.set(worktreePath, { entry, timer: setTimeout(() => finishReconciliation(worktreePath, true), RECONCILE_MS) });
    } else if (finished && !awaitingFacts) finishReconciliation(worktreePath, false);
    const settled = finished && !awaitingFacts;
    const result = settled && attempt?.phase === 'answered' ? attempt.result : undefined;
    const publishingError = result === undefined || attempt === undefined ? undefined : publishingRefusal(result, row, attempt.action);
    const failed = settled && attempt === undefined && entry?.action === 'create-pr' && !row.measurement.pr;
    const failure = failed ? prFailureFor(row, prFailures.get(entry)) : undefined;
    const waiting = held[worktreePath];
    // The turn the press waited on has ended, so the pen has had its say about it either way.
    const ranOut = waiting !== undefined && settles(row, { clickedAt: waiting.heldAt });
    const retired = failure === undefined && retiresPrFailure(row, get().failures[worktreePath], failureMarks.get(worktreePath));
    if (failure !== undefined) failureMarks.set(worktreePath, prFailureMark(row));
    else if (retired) failureMarks.delete(worktreePath);
    set((state) => ({
      rows: { ...state.rows, [worktreePath]: row },
      working: finished ? without(state.working, worktreePath) : state.working,
      held: ranOut ? without(state.held, worktreePath) : state.held,
      failures: failure !== undefined ? { ...state.failures, [worktreePath]: failure } : retired ? without(state.failures, worktreePath) : state.failures,
      ...(publishingError === undefined ? {} : { publishingRefusals: { ...state.publishingRefusals, [worktreePath]: publishingError } }),
    }));
    if (settled && entry !== undefined) {
      const toState = derivePillState(row, defaults).id;
      if (result !== undefined) settlePublishing(worktreePath, entry, row, result);
      else emitOutcome(worktreePath, entry, toState, failed || toState === entry.fromState ? 'unchanged' : 'advanced', failure);
    }
    if (worktreePath === openWorktree) emitShownIfChanged();
  },

  applyAll: (rows) => {
    set((state) => {
      const merged = { ...state.rows };
      for (const [path, row] of Object.entries(rows)) {
        if (isNewer(row, merged[path])) merged[path] = row;
      }
      return { rows: merged };
    });
    emitShownIfChanged();
  },

  click: async (worktreePath, action, text, pen) => {
    if (get().working[worktreePath]?.route === 'native') return;
    const waiting = get().held[worktreePath];
    if (queuedActionFor(waiting, pen) !== undefined && pen !== undefined && waiting !== undefined) {
      const answer = await studio()
        .agentCommand({ type: 'pen.discard', penId: pen.penId })
        .catch(ignoreRefusal('git-status', 'pen discard'));
      // Main refuses an id a join retired: the pen is someone else's now, so send nothing into it.
      if (answer?.accepted !== true) return;
      queuedPrs.delete(worktreePath);
      set((state) => ({ held: without(state.held, worktreePath) }));
      emitQueueEnd(worktreePath, waiting, 'cancelled');
      // The same words again are the take-back itself; different ones go on to queue in their place.
      if (waiting.text === text) return;
    }

    if (get().working[worktreePath]?.route === 'native') return;
    const fromState = derivePillState(get().rows[worktreePath], get().defaults).id;
    queuedPrs.delete(worktreePath);
    failureMarks.delete(worktreePath);
    finishReconciliation(worktreePath, true);
    const entry: WorkingEntry = { clickedAt: Date.now(), action, fromState };
    if (action === 'create-pr') prPrompts.set(entry, text);
    set((state) => ({ working: { ...state.working, [worktreePath]: entry }, failures: without(state.failures, worktreePath), publishingRefusals: without(state.publishingRefusals, worktreePath) }));
    emitClicked(worktreePath, fromState, action);
    const clear = (): void => {
      if (get().working[worktreePath] !== entry) return;
      const failure = action === 'create-pr' ? 'unknown' : undefined;
      set((state) => ({ working: without(state.working, worktreePath), failures: failure === undefined ? state.failures : { ...state.failures, [worktreePath]: failure } }));
      emitOutcome(worktreePath, entry, fromState, 'refused', failure);
    };
    try {
      const { accepted, held } = await studio().agentCommand({ type: 'prompt', text });
      if (!accepted) {
        clear();
        return;
      }
      if (held !== true) return;
      if (get().working[worktreePath] !== entry) return;
      if (dispatchedPrs.has(entry)) return;
      const nowHeld: HeldEntry = { heldAt: entry.clickedAt, action, fromState, text };
      if (action === 'create-pr') queuedPrs.set(worktreePath, { entry, text });
      set((state) => ({ working: without(state.working, worktreePath), held: { ...state.held, [worktreePath]: nowHeld } }));
      emitQueued(worktreePath, nowHeld);
    } catch {
      clear();
    }
  },

  setDefault: async (patch) => {
    const token = ++defaultsGeneration;
    const before = get().defaults;
    set({ defaults: { ...before, ...patch } });
    emitShownIfChanged();
    let settled: GitPillDefaults;
    try {
      settled = await studio().setGitPillDefault(patch);
    } catch {
      settled = before;
    }
    if (token !== defaultsGeneration) return;
    set({ defaults: settled });
    emitShownIfChanged();
  },

  applyDefaults: (defaults) => {
    set({ defaults });
    emitShownIfChanged();
  },
}));

export { useGitStatusStore };

let priming: Promise<void> | undefined;

export function primeGitStatus(): Promise<void> {
  priming ??= (async () => {
    const { apply, applyAll, applyDefaults, advanceNative } = useGitStatusStore.getState();

    studio().onGitStatusChanged(apply);
    studio().onGithubProjectProgress(advanceNative);
    studio().onAgentEvent(notePrToolResult);

    // A default chosen while the read is out moves the generation on, and the read's answer is then the older of the two.
    const asked = defaultsGeneration;
    const [rows, defaults] = await Promise.all([
      studio().listGitStatus().catch(ignoreRefusal('git-status', 'list read')),
      studio().gitPillDefaults().catch(ignoreRefusal('git-status', 'defaults read')),
    ]);
    if (rows !== undefined) applyAll(rows);
    if (defaults !== undefined && asked === defaultsGeneration) applyDefaults(defaults);
  })();
  return priming;
}

export function noteBrowserOpen(worktreePath: string): void {
  const { rows, defaults } = useGitStatusStore.getState();
  emitClicked(worktreePath, derivePillState(rows[worktreePath], defaults).id, 'open-in-browser');
}

export function noteNoActionPress(worktreePath: string, reason: GitPillNoActionReason): void {
  const { rows, defaults } = useGitStatusStore.getState();
  sendTelemetry({ event: 'git_pill_no_action', properties: {
    worktreePath,
    state: derivePillState(rows[worktreePath], defaults).id,
    reason,
  } });
}

export function resetGitStatusPrimeForTests(): void {
  priming = undefined;
  openWorktree = undefined;
  preparingWorktree = undefined;
  shownStateId = undefined;
  defaultsGeneration = 0;
  queuedPrs.clear();
  failureMarks.clear();
  for (const path of reconcilingPrs.keys()) finishReconciliation(path, false);
  unwatchOpenWorktree?.();
  unwatchOpenWorktree = undefined;
  useGitStatusStore.setState({ rows: {}, defaults: GIT_PILL_SHIPPED_DEFAULTS, working: {}, held: {}, failures: {}, publishingRefusals: {} });
}

function notePrToolResult(event: StudioEvent): void {
  if (event.cwd === undefined) return;
  const cwd = event.cwd;
  const state = useGitStatusStore.getState();
  if (state.working[cwd]?.route === 'native') return;
  const toolName = event.type === 'tool.start' ? event.name : event.type === 'permission.requested' ? event.toolName : undefined;
  if ((event.type === 'tool.start' || event.type === 'permission.requested')
    && (toolName === GITHUB_PROJECT_TOOL_NAME || toolName === `mcp__${STUDIO_TOOL_SERVER}__${GITHUB_PROJECT_TOOL_NAME}`)) {
    const input = event.input;
    const operation = input !== null && typeof input === 'object' && 'operation' in input ? input.operation : undefined;
    const action = operation === 'create-pr' ? 'create-pr' : operation === 'pull' ? 'download-changes' : operation === 'push' ? 'push' : undefined;
    if (action !== undefined) {
      const entry = state.working[cwd] ?? { route: 'agent' as const, clickedAt: event.ts, action, fromState: derivePillState(state.rows[cwd], state.defaults).id };
      const previous = agentPublishing.get(entry);
      if (event.ts < entry.clickedAt || (previous !== undefined && (event.ts < previous.startedAt
        || (previous.sessionId === event.sessionId && previous.toolCallId === event.toolCallId)))) return;
      agentPublishing.set(entry, { phase: 'pending', action, sessionId: event.sessionId, toolCallId: event.toolCallId, startedAt: event.ts });
      useGitStatusStore.setState({
        working: state.working[cwd] !== undefined ? state.working : { ...state.working, [cwd]: entry },
        publishingRefusals: without(state.publishingRefusals, cwd),
      });
      return;
    }
  }
  if (event.type === 'message.user') {
    const working = useGitStatusStore.getState().working[event.cwd];
    if (working !== undefined && event.ts >= working.clickedAt && prPrompts.get(working) === event.text) dispatchedPrs.add(working);
    const queued = queuedPrs.get(event.cwd);
    queuedPrs.delete(event.cwd);
    if (queued !== undefined && event.text === queued.text && event.ts >= queued.entry.clickedAt) {
      const entry = { ...queued.entry, clickedAt: event.ts };
      useGitStatusStore.setState((state) => ({ working: { ...state.working, [event.cwd!]: entry }, held: without(state.held, event.cwd!) }));
    }
    return;
  }
  const entry = useGitStatusStore.getState().working[event.cwd];
  if (entry !== undefined && event.type === 'tool.end') {
    const attempt = agentPublishing.get(entry);
    if (attempt !== undefined && attempt.sessionId === event.sessionId && attempt.toolCallId === event.toolCallId) {
      if (attempt.phase === 'pending' && event.ts >= attempt.startedAt) {
        const result = event.status === 'completed' || event.status === 'failed' ? readPublishingResult(event.result) : undefined;
        agentPublishing.set(entry, { ...attempt, phase: 'answered', result });
      }
      return;
    }
  }
  if (entry?.action !== 'create-pr' || event.ts < entry.clickedAt) return;
  const tools = prTools.get(entry) ?? new Map<string, string>();
  if (event.type === 'tool.start' || event.type === 'tool.update') {
    if (event.type === 'tool.start' && event.kind !== 'execute' && !/create_pull_request/i.test(event.name)) return;
    if (event.type === 'tool.update' && !tools.has(event.toolCallId)) return;
    if (event.type === 'tool.update' && /create_pull_request/i.test(tools.get(event.toolCallId) ?? '')) return;
    const input = event.input !== null && typeof event.input === 'object' ? event.input as Record<string, unknown> : undefined;
    const command = typeof input?.['command'] === 'string' ? input['command'] : typeof input?.['cmd'] === 'string' ? input['cmd'] : event.title ?? tools.get(event.toolCallId) ?? '';
    tools.set(event.toolCallId, event.type === 'tool.start' && /create_pull_request/i.test(event.name) ? `${event.name} ${command}` : command);
    prTools.set(entry, tools);
    return;
  }
  if (event.type !== 'tool.end') return;
  const command = tools.get(event.toolCallId);
  tools.delete(event.toolCallId);
  if (command === undefined) return;
  const pushing = /\bgit\b[^;&|\n]*\bpush\b/.test(command);
  const creatingPr = /\bgh\s+pr\s+create\b|create_pull_request/i.test(command);
  const publishing = pushing || creatingPr;
  const prerequisite = /\bgh\s+(?:auth\b|repo\s+view\b)/.test(command);
  if (!publishing && !prerequisite) return;
  if (event.status === 'failed' || event.isError === true) {
    const failure = classifyPrFailure(`${event.errorMessage ?? ''}\n${event.result ?? ''}`);
    if (failure !== undefined || publishing || !prFailures.has(entry)) prFailures.set(entry, failure ?? 'unknown');
  } else if (event.status === 'completed') {
    const previous = prFailures.get(entry);
    if (creatingPr || (previous === 'sign-in' && /\bgh\s+auth\b/.test(command)) || (previous === 'push-refused' && pushing)) prFailures.delete(entry);
  }
}
