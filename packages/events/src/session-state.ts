import {
  isSignInFixable,
  isLimitShaped,
  rateLimitHit,
  type RetryPrompt,
  type SessionState,
  type StudioEvent,
  type ToolCallView,
  type TranscriptItem,
} from './events.js';
import { isRepairAskInPersonsWords } from './project-setup.js';
import { isShareCanvasItemTool } from './studio-tools.js';
import { createTouchedFilesProjection } from './touched-files.js';

/** An allowlist, so a new event type defaults to leaving a standing notice alone (ONL-2491). */
const AGENT_ACTIVITY: ReadonlySet<StudioEvent['type']> = new Set([
  'text.start',
  'text.delta',
  'text.end',
  'thinking.start',
  'thinking.delta',
  'thinking.end',
  'tool.start',
  'tool.update',
  'tool.end',
  'permission.requested',
  'turn.ended',
  'session.error',
] satisfies readonly StudioEvent['type'][]);

export const emptyState: SessionState = {
  isStreaming: false,
  midTurn: 'steer',
  items: [],
  touchedFiles: [],
  awaitingApproval: [],
  modelSelection: { kind: 'default' },
  models: [],
  permissionModes: [],
  lastSeq: 0,
};

type UserRow = Extract<TranscriptItem, { kind: 'user' }>;

function advanceTurnProgress(progress: SessionState['turnProgress'], event: StudioEvent): SessionState['turnProgress'] {
  if (event.type === 'turn.started') return { turnId: event.turnId, phase: 'pending' };
  if (progress === undefined) return undefined;
  switch (event.type) {
    case 'turn.status': {
      if (event.turnId !== progress.turnId || progress.phase === 'responding') return progress;
      const phase = event.status === 'compacting' ? 'compacting' : 'pending';
      return phase === progress.phase ? progress : { turnId: progress.turnId, phase };
    }
    case 'turn.ended':
      return event.turnId === progress.turnId ? undefined : progress;
    case 'session.ended':
    case 'session.error':
      return undefined;
    case 'text.delta':
    case 'thinking.delta':
      return event.delta.length > 0 && progress.phase !== 'responding' ? { ...progress, phase: 'responding' } : progress;
    case 'text.end':
    case 'thinking.end':
      return event.text.length > 0 && progress.phase !== 'responding' ? { ...progress, phase: 'responding' } : progress;
    case 'tool.start':
    case 'permission.requested':
      return progress.phase === 'responding' ? progress : { ...progress, phase: 'responding' };
    default:
      return progress;
  }
}

const structures = new WeakMap<readonly TranscriptItem[], readonly TranscriptItem[]>();

export function transcriptStructureOf(items: readonly TranscriptItem[]): readonly TranscriptItem[] {
  return structures.get(items) ?? items;
}

/** Undefined for Studio's own words, which a resend would put in the person's mouth; a repair ask is asked again instead (ONL-2901). */
function resendOf(row: UserRow): RetryPrompt | undefined {
  if (row.hidden === true || (row.origin === 'studio' && !isRepairAskInPersonsWords(row))) return undefined;
  return {
    text: row.text,
    ...(row.attachments?.length ? { attachments: row.attachments } : {}),
    ...(row.context !== undefined ? { context: row.context } : {}),
    ...(row.origin === 'studio' || row.origin === 'suggestion' ? { origin: row.origin } : {}),
  };
}

export function resendOfLastPrompt(items: readonly TranscriptItem[]): RetryPrompt | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.kind === 'user') return resendOf(item);
  }
  return undefined;
}

export function foldSessionState(events: readonly StudioEvent[]): SessionState {
  return createSessionProjection().append(events);
}

export interface SessionProjection {
  append: (events: readonly StudioEvent[]) => SessionState;
}

export function createSessionProjection(): SessionProjection {
  const items: TranscriptItem[] = [];
  const tools = new Map<string, ToolCallView>();
  const toolOrder = new Map<string, number>();
  const toolGroups = new Map<string, number>();
  const dirtyGroups = new Set<number>();
  const dirtyTools = new Set<string>();
  const approvals = new Map<string, ToolCallView>();
  const touchedFiles = createTouchedFilesProjection();
  let structure: readonly TranscriptItem[] = [];
  let itemsRevision = 0;
  let structureRevision = 0;
  const appendItem = (item: TranscriptItem): void => {
    items.push(item);
    itemsRevision += 1;
    structureRevision += 1;
  };
  const replaceItem = (index: number, item: TranscriptItem, structural = true): void => {
    items[index] = item;
    itemsRevision += 1;
    if (structural) structureRevision += 1;
  };
  const textIndex = new Map<string, number>();
  const streamingIndices = new Set<number>();
  const startStream = (blockId: string): void => {
    const previous = textIndex.get(blockId);
    if (previous !== undefined) streamingIndices.delete(previous);
    textIndex.set(blockId, items.length);
    streamingIndices.add(items.length);
  };
  let openToolGroup: number | null = null;
  /** `id` stays absent until a turn claims the groups: codex opens steps before `turn/started` names the turn (ONL-2383). */
  let activeToolTurn: { id?: string; groups: number[] } | undefined;
  /** Keyed per stream: sub-agent blocks interleave with the root's, and one shared index left two parallel `Task` thoughts settling each other. */
  const openThinking = new Map<string, number>();
  const streamKey = (parentToolUseId?: string): string => parentToolUseId ?? 'root';
  let turnTextIndices: number[] = [];
  let turnPrompt: RetryPrompt | undefined;
  let turnHasPrompt = false;
  let turnPromptId: string | undefined;
  let turnHasErrorRow = false;
  let pendingSuggestion: { turnId: string; rowIndex: number } | undefined;
  /** Kept past `turn.ended`: a failed result's `session.error` follows the end (ONL-2187). */
  let currentTurnId: string | undefined;
  let lastUserTurnId: string | undefined;
  let usageErrorId: string | undefined;
  /** A dismissal interrupts its turn to end it, which is not a stop to resume (ONL-2901). */
  let dismissedSinceUser = false;
  const userRows = new Map<string, number>();
  const pendingSteers = new Map<string, UserRow>();

  let state: SessionState = {
    ...emptyState,
    items: [],
    awaitingApproval: [],
    models: [],
    permissionModes: [],
  };

  const closeToolGroup = (): void => {
    openToolGroup = null;
  };

  const settleToolTurn = (phase: 'succeeded' | 'failed'): void => {
    for (const index of activeToolTurn?.groups ?? []) {
      const group = items[index];
      if (group?.kind === 'tools') replaceItem(index, { ...group, turnPhase: phase }, false);
      if (phase === 'succeeded' && openToolGroup === index) closeToolGroup();
    }
    activeToolTurn = undefined;
  };

  const settleOne = (key: string): void => {
    const idx = openThinking.get(key);
    if (idx === undefined) return;
    const it = items[idx];
    if (it && it.kind === 'assistant-thinking' && it.isStreaming) {
      replaceItem(idx, { ...it, isStreaming: false });
      streamingIndices.delete(idx);
    }
    openThinking.delete(key);
  };

  const settleThinking = (parentToolUseId?: string, allStreams = false): void => {
    if (allStreams) {
      for (const key of [...openThinking.keys()]) settleOne(key);
      return;
    }
    settleOne(streamKey(parentToolUseId));
  };

  const unknown = new Set<string>();
  const editTool = (id: string): ToolCallView | undefined => {
    const held = tools.get(id);
    if (held === undefined) return undefined;
    const next = { ...held };
    tools.set(id, next);
    dirtyTools.add(id);
    const group = toolGroups.get(id);
    if (group !== undefined) dirtyGroups.add(group);
    return next;
  };
  return { append(events) {
  if (events.length === 0) return state;
  const previousItemsRevision = itemsRevision;
  const previousStructureRevision = structureRevision;
  state = { ...state };
  for (const e of events) {
    state.lastSeq = e.seq;
    state.turnProgress = advanceTurnProgress(state.turnProgress, e);
    if (AGENT_ACTIVITY.has(e.type)) {
      state.retrying = undefined;
      state.retryingSince = undefined;
      state.silentSince = undefined;
    }
    switch (e.type) {
      case 'session.started':
        usageErrorId = undefined;
        state.sessionId = e.sessionId;
        state.cwd = e.cwd;
        if (e.modelSelection !== undefined) state.modelSelection = e.modelSelection;
        // Guarded: a re-announced session that omits these must not blank a value a prior event set.
        if (e.harnessId !== undefined) state.harnessId = e.harnessId;
        if (e.permissionMode !== undefined) state.permissionMode = e.permissionMode;
        break;

      case 'session.welcome':
        closeToolGroup();
        settleThinking(undefined, true);
        appendItem({ kind: 'welcome', id: e.eventId, workspace: e.workspace });
        break;

      case 'session.settings':
        if (e.connectors !== undefined) state.connectors = e.connectors ?? undefined;
        if (e.skills !== undefined) state.skills = e.skills;
        if (e.skillsUnavailable !== undefined) state.skillsUnavailable = e.skillsUnavailable;
        if (e.models !== undefined) state.models = e.models;
        if (e.modelSelection !== undefined) state.modelSelection = e.modelSelection;
        // `effort: null` clears the level; `undefined` leaves it.
        if (e.effort !== undefined) state.effort = e.effort ?? undefined;
        if (e.permissionMode !== undefined) state.permissionMode = e.permissionMode;
        if (e.permissionModes !== undefined) state.permissionModes = e.permissionModes;
        break;

      case 'session.ended':
        pendingSuggestion = undefined;
        settleToolTurn('failed');
        if (e.reason === 'interrupted') state.interrupted = !dismissedSinceUser;
        else if (e.reason === 'error') state.interrupted = false;
        else state.interrupted ??= false;
        state.isStreaming = false;
        state.turnStartedAt = undefined;
        settleThinking(undefined, true);
        break;

      case 'session.boundary':
        pendingSuggestion = undefined;
        settleToolTurn('failed');
        closeToolGroup();
        settleThinking(undefined, true);
        appendItem({ kind: 'boundary', id: e.eventId, message: e.message });
        // The failure above is behind the boundary; `turnPrompt` is not, since a prompt
        // still in flight is answered by the conversation that starts here (ONL-2925).
        turnHasErrorRow = false;
        currentTurnId = undefined;
        lastUserTurnId = undefined;
        state.error = undefined;
        state.failedTurn = undefined;
        break;

      case 'session.error':
        pendingSuggestion = undefined;
        closeToolGroup();
        settleThinking(undefined, true);
        // The sign-in card, or codex's banner, renders a failure a sign-in can fix (ONL-2187, ONL-2114, ONL-2491); one Claude death raises two errors, one card.
        if (!isSignInFixable(e.code) && !(turnHasPrompt && turnHasErrorRow)) {
          usageErrorId = e.eventId;
          appendItem({
            kind: 'error',
            id: e.eventId,
            message: e.message,
            code: e.code,
            ...(e.code === 'billing_error' ? { limit: { window: 'credits' as const } } :
              isLimitShaped(e.code, e.apiErrorStatus) ? { limit: rateLimitHit(state.limits ?? [], e.ts / 1000) } : {}),
            ...(e.apiErrorStatus === undefined ? {} : { apiErrorStatus: e.apiErrorStatus }),
            ...(turnPrompt && e.code !== 'billing_error' ? { retry: turnPrompt } : {}),
          });
          turnHasErrorRow = true;
        }
        state.error = { message: e.message, code: e.code };
        if (currentTurnId !== undefined) state.failedTurn = { turnId: currentTurnId, code: e.code };
        break;

      case 'turn.status':
      case 'turn.files':
        break;

      case 'turn.started':
        if (pendingSuggestion?.turnId !== e.turnId) pendingSuggestion = undefined;
        if (activeToolTurn?.id !== e.turnId) {
          const unclaimed = activeToolTurn !== undefined && activeToolTurn.id === undefined ? activeToolTurn.groups : undefined;
          // A turn this one supersedes never reported success, and codex drops a live turn without ending it (ONL-2519).
          if (activeToolTurn !== undefined && unclaimed === undefined) settleToolTurn('failed');
          activeToolTurn = { id: e.turnId, groups: unclaimed ?? [] };
        }
        state.interrupted = false;
        dismissedSinceUser = false;
        state.error = undefined;
        state.failedTurn = undefined;
        state.retrying = undefined;
        state.retryingSince = undefined;
        state.silentSince = e.ts;
        currentTurnId = e.turnId;
        state.latestTurnId = e.turnId;
        state.isStreaming = true;
        state.turnStartedAt = e.ts;
        turnTextIndices = [];
        if (turnPromptId !== e.turnId) {
          turnPrompt = undefined;
          turnPromptId = undefined;
          turnHasPrompt = false;
        }
        turnHasErrorRow = false;
        break;

      case 'message.user':
        state.interrupted = false;
        dismissedSinceUser = false;
        const joinsTurn = e.turnId === lastUserTurnId;
        lastUserTurnId = e.turnId;
        const row: UserRow = {
          kind: 'user',
          id: e.eventId,
          text: e.text,
          ...(e.origin === undefined ? {} : { origin: e.origin }),
          ...(e.hidden === true ? { hidden: true as const } : {}),
          ...(e.attachments?.length ? { attachments: e.attachments } : {}),
          ...(e.context !== undefined ? { context: e.context } : {}),
          ...(e.delivery === undefined ? {} : { delivery: e.delivery }),
          ...(joinsTurn ? { joinsTurn: true as const } : {}),
        };
        if (e.delivery === 'steering' && e.messageId !== undefined) {
          pendingSteers.set(e.messageId, row);
          itemsRevision += 1;
          structureRevision += 1;
        } else {
          closeToolGroup();
          settleThinking(undefined, true);
          if (e.messageId !== undefined) userRows.set(e.messageId, items.length);
          if (row.origin === 'suggestion' && !joinsTurn && !row.hidden && row.delivery === undefined) {
            pendingSuggestion = { turnId: e.turnId, rowIndex: items.length };
          }
          appendItem(row);
        }
        turnPrompt = resendOf(row);
        turnHasPrompt = true;
        turnPromptId = e.turnId;
        break;

      case 'message.delivery': {
        const pending = pendingSteers.get(e.messageId);
        if (pending !== undefined) {
          closeToolGroup();
          settleThinking(undefined, true);
          userRows.set(e.messageId, items.length);
          appendItem(pending);
          pendingSteers.delete(e.messageId);
        }
        const idx = userRows.get(e.messageId);
        const it = idx === undefined ? undefined : items[idx];
        if (idx === undefined || it === undefined || it.kind !== 'user') break;
        if (e.outcome === 'delivered') {
          const { delivery: _cleared, ...rest } = it;
          replaceItem(idx, rest);
        } else {
          replaceItem(idx, { ...it, delivery: e.outcome });
        }
        break;
      }

      case 'text.start': {
        closeToolGroup();
        settleThinking(e.parentToolUseId);
        turnTextIndices.push(items.length);
        startStream(e.blockId);
        appendItem({
          kind: 'assistant-text',
          id: e.blockId,
          text: '',
          isStreaming: true,
          startedAt: e.ts,
        });
        break;
      }
      case 'thinking.start': {
        closeToolGroup();
        settleThinking(e.parentToolUseId);
        startStream(e.blockId);
        openThinking.set(streamKey(e.parentToolUseId), items.length);
        appendItem({ kind: 'assistant-thinking', id: e.blockId, text: '', isStreaming: true });
        break;
      }

      case 'text.delta':
      case 'thinking.delta': {
        const idx = textIndex.get(e.blockId);
        if (idx == null) {
          // A replay from `sinceSeq` can begin mid-block.
          closeToolGroup();
          settleThinking();
          if (e.type === 'text.delta') {
            turnTextIndices.push(items.length);
            startStream(e.blockId);
            appendItem({
              kind: 'assistant-text',
              id: e.blockId,
              text: e.delta,
              isStreaming: true,
              startedAt: e.ts,
            });
          } else {
            startStream(e.blockId);
            openThinking.set(streamKey(undefined), items.length);
            appendItem({
              kind: 'assistant-thinking',
              id: e.blockId,
              text: e.delta,
              isStreaming: true,
            });
          }
        } else {
          const it = items[idx];
          if (it && (it.kind === 'assistant-text' || it.kind === 'assistant-thinking')) {
            replaceItem(idx, { ...it, text: it.text + e.delta }, false);
          }
        }
        break;
      }

      case 'text.end':
      case 'thinking.end': {
        const idx = textIndex.get(e.blockId);
        const it = idx == null ? undefined : items[idx];
        if (idx != null && it && (it.kind === 'assistant-text' || it.kind === 'assistant-thinking')) {
          const isStreaming = e.type === 'text.end' && e.untilTurnEnd === true;
          replaceItem(idx, { ...it, text: e.text || it.text, isStreaming });
          if (isStreaming) streamingIndices.add(idx);
          else streamingIndices.delete(idx);
        }
        break;
      }

      case 'tool.start': {
        const view: ToolCallView = {
          toolCallId: e.toolCallId,
          name: e.name,
          kind: e.kind,
          title: e.title,
          target: e.target,
          ...(e.fileActivity !== undefined ? { fileActivity: e.fileActivity } : {}),
          status: e.status,
          displayStatus: e.status,
          input: e.input,
          parentToolUseId: e.parentToolUseId,
          startedAt: e.ts,
        };
        if (tools.has(e.toolCallId)) {
          Object.assign(editTool(e.toolCallId)!, {
            name: e.name,
            kind: e.kind,
            title: e.title,
            target: e.target,
            ...(e.fileActivity !== undefined ? { fileActivity: e.fileActivity } : {}),
          });
          break;
        }
        tools.set(e.toolCallId, view);
        dirtyTools.add(e.toolCallId);
        toolOrder.set(e.toolCallId, toolOrder.size);
        if (openToolGroup == null) {
          settleThinking(e.parentToolUseId);
          openToolGroup = items.length;
          activeToolTurn ??= { groups: [] };
          activeToolTurn.groups.push(openToolGroup);
          appendItem({ kind: 'tools', id: e.eventId, calls: [view], turnPhase: 'running' });
        } else {
          const g = items[openToolGroup];
          if (g && g.kind === 'tools') {
            replaceItem(openToolGroup, { ...g, calls: [...g.calls, view] });
          }
        }
        toolGroups.set(e.toolCallId, openToolGroup);
        dirtyGroups.add(openToolGroup);
        break;
      }

      case 'tool.update': {
        const v = editTool(e.toolCallId);
        if (!v) break;
        Object.assign(v, {
          ...(e.status ? { status: e.status } : {}),
          ...(e.input !== undefined ? { input: e.input } : {}),
          ...(e.title ? { title: e.title } : {}),
          ...(e.target ? { target: e.target } : {}),
          ...(e.fileActivity !== undefined ? { fileActivity: e.fileActivity } : {}),
        });
        break;
      }

      case 'tool.end': {
        const v = editTool(e.toolCallId);
        if (!v) break;
        Object.assign(v, {
          status: e.status,
          result: e.result,
          resultLanguage: e.resultLanguage,
          errorMessage: e.errorMessage,
          durationMs: e.durationMs,
          waitedMs: e.waitedMs,
          ranMs: e.ranMs,
          additions: e.additions,
          deletions: e.deletions,
          ...(e.images?.length ? { images: e.images } : {}),
        });
        if (v.permission) v.permission = { ...v.permission, stale: true };
        break;
      }

      case 'permission.requested': {
        const v = editTool(e.toolCallId);
        if (!v) break;
        delete v.shareRequestOutcome;
        v.permission = {
          requestId: e.requestId,
          title: e.title,
          description: e.description,
          decisionReason: e.decisionReason,
          deletePaths: e.deletePaths,
          options: e.options,
          questions: e.questions,
          destructiveClass: e.destructiveClass,
        };
        break;
      }

      case 'permission.resolved': {
        const v = editTool(e.toolCallId);
        if (!v) break;
        if (isShareCanvasItemTool(v.name)) {
          if (v.permission?.requestId !== e.requestId) break;
          v.shareRequestOutcome = e.outcome;
        }
        if (e.answers !== undefined && v.permission?.questions !== undefined) v.answeredQuestions = { questions: v.permission.questions, answers: e.answers };
        if (e.dismissed === true && v.permission?.questions !== undefined) {
          v.dismissedQuestions = v.permission.questions;
          dismissedSinceUser = true;
        }
        v.permission = undefined;
        break;
      }

      case 'turn.ended': {
        const turnSucceeded = e.isError !== true && (e.stopReason === 'completed' || e.stopReason === 'success' || e.stopReason === 'end_turn');
        if (pendingSuggestion?.turnId === e.turnId) {
          const { rowIndex } = pendingSuggestion;
          pendingSuggestion = undefined;
          const row = items[rowIndex];
          if (row?.kind === 'user' && row.delivery === undefined && turnSucceeded) {
            replaceItem(rowIndex, { ...row, suggestionOutcome: 'succeeded' });
          }
        }
        if (activeToolTurn !== undefined && (activeToolTurn.id === undefined || activeToolTurn.id === e.turnId)) {
          settleToolTurn(turnSucceeded ? 'succeeded' : 'failed');
        }
        state.interrupted = (e.stopReason === 'interrupted' || e.stopReason === 'aborted') && !dismissedSinceUser;
        // No cumulative cost is projected: the SDK's `total_cost_usd` restarts on a resumed session.
        state.isStreaming = false;
        state.turnStartedAt = undefined;
        for (const idx of streamingIndices) {
          const it = items[idx];
          if (
            it &&
            (it.kind === 'assistant-text' || it.kind === 'assistant-thinking') &&
            it.isStreaming
          ) {
            replaceItem(idx, { ...it, isStreaming: false });
          }
        }
        streamingIndices.clear();
        if (typeof e.durationMs === 'number') {
          // Net of the wait: the settled row must not jump past the number the live row froze at (ONL-2295).
          const durationMs = Math.max(0, e.durationMs - (e.waitedMs ?? 0));
          for (const idx of turnTextIndices) {
            const it = items[idx];
            if (it && it.kind === 'assistant-text') {
              replaceItem(idx, { ...it, durationMs });
            }
          }
        }
        if (e.tokens !== undefined) {
          const tokens = e.tokens;
          for (const idx of turnTextIndices) {
            const it = items[idx];
            if (it && it.kind === 'assistant-text') {
              replaceItem(idx, { ...it, tokens });
            }
          }
        }
        turnTextIndices = [];
        break;
      }
      case 'usage.account':
        if (state.usageAccount === e.account) break;
        if (state.usageAccount !== undefined || e.account === null) usageErrorId = undefined;
        state.usageAccount = e.account;
        state.limits = [];
        delete state.limitsAvailability;
        for (const [index, item] of items.entries()) {
          if (item.kind === 'error' && item.limit?.resetsAt !== undefined) {
            replaceItem(index, { ...item, limit: { window: item.limit.window } });
          }
        }
        break;
      case 'usage.limits':
        if (state.usageAccount !== e.account) break;
        state.limits = e.availability === undefined
          ? [...new Map([...(state.limits ?? []), ...e.windows].map((window) => [window.kind, window])).values()]
          : e.windows;
        state.limitsAvailability = e.availability ?? 'available';
        {
          const last = items[items.length - 1];
          if (last?.kind === 'error' && last.id === usageErrorId && isLimitShaped(last.code, last.apiErrorStatus) && last.limit?.window === 'unknown') {
            replaceItem(items.length - 1, { ...last, limit: rateLimitHit(state.limits, e.ts / 1000) });
          }
        }
        break;

      // The only writer of `state.retrying`; the loop head above only clears it.
      case 'session.retrying':
        state.retryingSince ??= e.ts;
        state.retrying = {
          ...(e.attempt === undefined ? {} : { attempt: e.attempt }),
          status: e.status,
          ...(e.kind === undefined ? {} : { kind: e.kind }),
        };
        break;

      default: {
        const unreached: never = e;
        unknown.add((unreached as { type: string }).type);
      }
    }
  }
  if (unknown.size > 0 && unknown.size !== state.unknownEventTypes?.length) state.unknownEventTypes = [...unknown];

  const withDisplay = (t: ToolCallView): ToolCallView => ({
    ...t,
    displayStatus:
      t.permission && !t.permission.stale ? 'awaiting_approval' : t.status,
  });

  let approvalsChanged = false;
  for (const index of dirtyGroups) {
    const group = items[index];
    if (group?.kind !== 'tools') continue;
    const calls = group.calls.map((call) => {
      if (!dirtyTools.has(call.toolCallId)) return call;
      const view = withDisplay(tools.get(call.toolCallId) ?? call);
      if (view.permission && !view.permission.stale) {
        approvals.set(view.toolCallId, view);
        approvalsChanged = true;
      } else if (approvals.delete(view.toolCallId)) approvalsChanged = true;
      return view;
    });
    replaceItem(index, { ...group, calls });
  }
  if (approvalsChanged) state.awaitingApproval = [...approvals.values()].sort((first, second) => toolOrder.get(first.toolCallId)! - toolOrder.get(second.toolCallId)!);
  dirtyGroups.clear();
  dirtyTools.clear();
  if (itemsRevision !== previousItemsRevision) state.items = [...items, ...pendingSteers.values()];
  if (structureRevision !== previousStructureRevision) structure = state.items;
  structures.set(state.items, structure);
  state.touchedFiles = touchedFiles.append(events);
  return state;
  } };
}
