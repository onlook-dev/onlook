import type {
  DeliveryOutcome,
  FileActivity,
  PromptOrigin,
  StudioEvent,
  ToolKind,
  ToolStatus,
  ToolFileChange,
} from '@studio/events';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { deleteProjectFilesOutcome, isRecord, PERF_SPAN } from '@studio/events';
import { measureSpan } from '../perf/probe.js';
import { CLAUDE_PRESENTATION } from './reduce.js';
import { CAPTURE_FRAME_TOOL, CREATE_PROJECT_TAB_TOOL, EVALUATE_IN_FRAME_TOOL, LIST_FRAMES_TOOL, READ_FRAME_TOOL, SET_FRAME_URL_TOOL, STUDIO_MCP_SERVER } from './tool-names.js';
import { inWorktree, reportWrittenPaths, writeTarget } from './written-paths.js';
import { toolFileChanges } from './tool-file-changes.js';
import { TurnFileChanges } from './turn-file-changes.js';
import { TurnWatchdog } from './turn-watchdog.js';
import { compactCompletedBlocks } from './transcript-journal.js';
import { isQuotaEvent } from './rate-limits.js';
import { unrefTimer } from '../tabs/timers.js';
import { emptyToolKindCounts, emptyUnfinishedByKind, turnToolKind, type TurnToolKind, type TurnToolKindCounts, type UnfinishedByKind, type UnfinishedOutcome } from './turn-tool-kinds.js';

const FRAME_INSPECTION_TOOLS: ReadonlySet<string> = new Set([CAPTURE_FRAME_TOOL, EVALUATE_IN_FRAME_TOOL, LIST_FRAMES_TOOL, READ_FRAME_TOOL]);

// Presented as edits in the chat; they change no file (ONL-2857).
const NAVIGATION_TOOLS: ReadonlySet<string> = new Set([SET_FRAME_URL_TOOL, CREATE_PROJECT_TAB_TOOL]);

// Distributive: a plain `Omit` collapses the union, and `push({type:'tool.end'})` compiles without `toolCallId`.
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type EventInput = DistributiveOmit<
  StudioEvent,
  'sessionId' | 'eventId' | 'seq' | 'ts'
>;

export type AnnounceSource = 'hook' | 'permission' | 'assistant' | 'stream';

/** `present()` may rewrite `name`: `classify.ts` keys off `Bash`, and codex sends `bash` (ONL-2018). */
export interface EventPresentation {
  present(
    name: string,
    input: unknown,
    cwd: string,
  ): { name: string; kind: ToolKind; title: string; target?: string; changedTargets?: string[]; fileActivity?: FileActivity };
  resultLanguage(kind: ToolKind, name: string): string;
  diffStats(name: string, input: unknown): { additions?: number; deletions?: number };
}

export type BlockKind = 'text' | 'thinking';

/** One display frame, the cadence the renderer already applies its events on (ONL-3790). */
const ONE_FRAME_MS = 17;

/** Injected so a test drives the window by hand; a real timer holds chunks for wall-clock milliseconds. */
export interface PublicationClock {
  delay: (run: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clear: (timer: ReturnType<typeof setTimeout>) => void;
}

const FRAME_CLOCK: PublicationClock = { delay: unrefTimer, clear: clearTimeout };

type ToolCall = {
  name: string;
  approvalOnly: boolean;
} & (
  | { phase: 'provisional' | 'active' | 'ending'; input: unknown; presentation: ReturnType<EventPresentation['present']>; startedAt?: number; waitedMs: number }
  | { phase: 'ended' }
);

function replayToolInput(name: string | undefined, input: unknown): unknown {
  if (!['Write', 'Edit', 'MultiEdit', 'Delete', 'fileChange'].includes(name ?? '') || !isRecord(input)) return input;
  const retained = { ...input };
  delete retained['content'];
  delete retained['old_string'];
  delete retained['new_string'];
  delete retained['edits'];
  if (Array.isArray(retained['changes'])) {
    retained['changes'] = retained['changes'].map((change: unknown) => {
      if (!isRecord(change)) return change;
      const metadata = { ...change };
      delete metadata['diff'];
      return metadata;
    });
  }
  return retained;
}

function completeStringFields(partialJson: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const match of partialJson.matchAll(/"((?:[^"\\]|\\.)*)"\s*:\s*"((?:[^"\\]|\\.)*)"/g)) {
    try {
      fields[JSON.parse(`"${match[1] ?? ''}"`) as string] = JSON.parse(
        `"${match[2] ?? ''}"`,
      ) as string;
    } catch {
      // An escape the regex accepted but JSON does not.
    }
  }
  return fields;
}

/** Counts only; the telemetry guardrail allows volume, never content. */
export interface TurnTally {
  turnId: string;
  durationMs: number;
  toolCallCount: number;
  mcpToolCallCount: number;
  permissionRequestCount: number;
  permissionDeniedCount: number;
  promptChars: number;
  responseChars: number;
  filesChanged: number;
  /** Completed `execute` targets — every command, not only a writing one (ONL-2463). */
  executeTargets: number;
  /** Of `durationMs`, the part spent holding a question for the designer (ONL-2295). */
  waitedMs: number;
  hadFailedEdit: boolean;
  hadQuestion: boolean;
  userMessages?: number;
  hadPlan?: boolean;
  attemptedFrameInspection?: boolean;
  hadProviderStall?: boolean;
  toolKinds?: TurnToolKindCounts;
  failedToolCount?: number;
  deniedToolCount?: number;
  canceledToolCount?: number;
  inSubagentToolCount?: number;
  unfinishedByKind?: UnfinishedByKind;
}

export type TurnCallOutcome = 'completed' | 'failed' | 'denied' | 'canceled';

export interface SessionEndSummary {
  reason: 'completed' | 'error' | 'interrupted' | 'max_turns';
  durationMs: number;
  turnCount: number;
  /** The last cumulative figure the backend reported. Absent when no turn cost anything, or when it reports no cost at all. */
  totalCostUsd?: number;
}

/** A turn the session teardown killed, kept separable from a user's own Stop (ONL-2463). */
export const SESSION_CLOSED = 'session_closed';

/** What a backend reports about a finished turn: counts, lengths and enumerated ids, never content. */
export interface TurnSummary extends TurnTally {
  /** The backend's own terminal word for the turn, from its closed set. */
  stopReason?: string;
  /** Absent reads as the user's, the same polarity `isUserSpoken` uses (ONL-2463). */
  origin?: PromptOrigin;
  /** Claude reports attempt counts; Codex's retry notifications provide observations, not an attempt ordinal. */
  retryAttempts?: number | null;
  retryObservedCount?: number;
  retryLastStatus?: number | null;
  retryErrorKind?: string;
}

function freshTally() {
  return {
    toolCallCount: 0,
    permissionRequestCount: 0,
    permissionDeniedCount: 0,
    promptChars: 0,
    responseChars: 0,
    hadFailedEdit: false,
    hadQuestion: false,
    userMessages: 0,
    hadPlan: false,
    attemptedFrameInspection: false,
    toolKinds: emptyToolKindCounts(),
  };
}

// A replayed `session.settings` catalog would re-announce a dead session's list over the live one (ONL-2115).
function replayable(row: StudioEvent): StudioEvent {
  // No turn is live during a restore, so a block held open until this one's end would stream forever (ONL-3441).
  if (row.type === 'text.end' && row.untilTurnEnd === true) {
    const { untilTurnEnd: _live, ...settled } = row;
    return settled;
  }
  if (row.type === 'session.started') {
    const { modelSelection: _selection, ...rest } = row;
    return rest;
  }
  if (row.type === 'session.settings') {
    const { models: _catalog, modelSelection: _selection, ...rest } = row;
    return rest;
  }
  return row;
}

export interface TurnObservationOptions {
  onTurnStarted?: (turnId: string, origin: PromptOrigin) => void;
  onTurnStalled?: (turnId: string, silentMs: number) => void;
}

export interface EventLogOptions extends TurnObservationOptions {
  sessionId: string;
  cwd: string;
  emit: (event: StudioEvent) => void;
  /** Dev only: triples the payload crossing IPC. */
  keepRaw?: boolean;
  presentation?: EventPresentation;
  connectorToolNames?: () => boolean;
  onToolFailed?: (name: string, result: string) => string | undefined;
  clock?: PublicationClock;
}

export class EventLog {
  readonly events: StudioEvent[] = [];
  readonly sessionId: string;
  readonly cwd: string;

  private readonly emit: (event: StudioEvent) => void;
  private readonly presentation: EventPresentation;
  private readonly keepRaw: boolean;
  private restoring = false;
  private stored = 0;
  private seq = 0;
  private eventCounter = 0;
  /** `firstDelta` is where this block's rows start, so ending it folds them without rescanning the session. */
  private readonly streamedBlocks = new Map<string, { kind: BlockKind; firstDelta: number; text: string; phase: 'waiting' | 'streaming' }>();

  private readonly clock: PublicationClock;
  private publication: { phase: 'idle' } | { phase: 'open'; revision: number; timer: ReturnType<typeof setTimeout> } | { phase: 'closed' } = { phase: 'idle' };
  private publicationRevision = 0;
  /** One stamped row per open block, already in `events` and in the block's text: only its publication waits (ONL-3790). */
  private readonly held = new Map<string, StudioEvent & { delta: string }>();

  private readonly toolCalls = new Map<string, ToolCall>();
  /**
   * Names and outcomes only, kept past a turn's pruning so a late announce is answered the same either
   * side of one. `settled` is false for the cancellation a restore assumes for a row left open, which
   * the session may still replace with what really became of the call (ONL-3441).
   */
  private readonly terminalToolCalls = new Map<string, { name: string; outcome: ToolStatus | 'sign-in'; settled: boolean }>();
  readonly unmappedTypes = new Map<string, number>();

  private readonly openBlocks = new Map<string, string>();
  private readonly blockKinds = new Map<string, BlockKind>();
  private readonly toolBlocks = new Map<
    string,
    { toolCallId: string; partialJson: string; targeted: boolean }
  >();
  private blockCounter = 0;
  private turnCounter = 0;
  private currentTurnId = 't0';
  private turnStartedAt?: number;
  private turnWaited = 0;
  private questionParkedAt?: number;
  private tallyCounts = freshTally();
  private readonly mcpToolCalls = new Set<string>();
  private readonly toolCallKinds = new Map<string, TurnToolKind>();
  private readonly turnCallOutcomes = new Map<string, TurnCallOutcome | 'open'>();
  private readonly turnSubagentCalls = new Set<string>();
  private mcpServerNames: string[] = [];
  private planMode = false;
  private changedTargets = new Set<string>();
  private readonly fileChanges = new Map<string, Map<string, ToolFileChange>>();
  private readonly turnDiskChanges?: TurnFileChanges;
  private executeTargets = new Set<string>();
  private readonly watchdog: TurnWatchdog;
  private readonly onTurnStarted?: TurnObservationOptions['onTurnStarted'];
  private readonly onToolFailed?: EventLogOptions['onToolFailed'];
  private readonly connectorToolNames?: EventLogOptions['connectorToolNames'];

  constructor(options: EventLogOptions) {
    this.sessionId = options.sessionId;
    this.cwd = options.cwd;
    this.turnDiskChanges = existsSync(join(options.cwd, '.git')) ? new TurnFileChanges(options.cwd) : undefined;
    this.turnDiskChanges?.onChange((turnId, observation) => this.push({ type: 'turn.files', turnId, observation }));
    this.emit = options.emit;
    this.clock = options.clock ?? FRAME_CLOCK;
    this.keepRaw = options.keepRaw ?? false;
    this.presentation = options.presentation ?? CLAUDE_PRESENTATION;
    this.onTurnStarted = options.onTurnStarted;
    this.onToolFailed = options.onToolFailed;
    this.connectorToolNames = options.connectorToolNames;
    this.watchdog = new TurnWatchdog(options.onTurnStalled === undefined ? undefined : (silentMs) => options.onTurnStalled?.(this.currentTurnId, silentMs));
  }

  /** Publishes first: a seq a reader is told about has to have been sent (ONL-3790). */
  get lastSeq(): number {
    this.release();
    return this.seq;
  }

  private presentTool(name: string, input: unknown): ReturnType<EventPresentation['present']> {
    const presented = this.presentation.present(name, input, this.cwd);
    const write = writeTarget(name, input);
    if (write !== undefined) return { ...presented, fileActivity: inWorktree(write, this.cwd) === null ? 'outside-project' : 'unchanged' };
    if (!this.connectorToolNames?.() || !presented.name.startsWith('mcp__')) return presented;
    const explicit = name === 'mcpToolCall' ? (input as { server?: unknown } | null)?.server : undefined;
    const server = typeof explicit === 'string' ? explicit : this.mcpServerNames.find((candidate) => presented.name.startsWith(`mcp__${candidate}__`)) ?? presented.name.split('__')[1];
    if (!server || server === STUDIO_MCP_SERVER) return presented;
    const tool = presented.name.slice(`mcp__${server}__`.length).replace(/_/g, ' ');
    return { ...presented, title: server, target: `${server}: ${tool}` };
  }

  get isRestoringTranscript(): boolean { return this.restoring; }

  /** How many leading rows the transcript already holds, so a save appends under them (ONL-3441). */
  get storedRows(): number { return this.stored; }

  /** Nothing of this session is saved any more, so the next save writes all of it. */
  forgetStoredRows(): void { this.stored = 0; }

  private readonly liveQuota = new Map<StudioEvent['type'], StudioEvent>();

  since(sinceSeq?: number): StudioEvent[] {
    this.release();
    const rows = sinceSeq == null ? [...this.events] : this.events.filter((event) => event.seq > sinceSeq);
    if (this.liveQuota.size === 0) return rows;
    for (const event of this.liveQuota.values()) if (sinceSeq == null || event.seq > sinceSeq) rows.push(event);
    return rows.sort((left, right) => left.seq - right.seq);
  }

  /** Rows are restamped (a foreign sessionId wipes the renderer's buffer, a low seq reads as seen) and emitted (ONL-2124, ONL-2125). */
  restore(rows: readonly StudioEvent[]): void {
    this.restoring = true;
    const folded = compactCompletedBlocks(rows.filter((row) => !isQuotaEvent(row)));
    // Only a bare session whose rows came back as they were saved: anything else makes the leading rows
    // something other than the saved ones, and the save that follows has to rewrite (ONL-3441).
    this.stored = this.events.length === 0 && folded.length === rows.length ? rows.length : 0;
    try { this.restoreRows(folded); }
    finally { this.restoring = false; }
  }

  private restoreRows(rows: readonly StudioEvent[]): void {
    const open = new Map<string, { name: string; kind: ToolKind }>();
    const toolNames = new Map<string, string>();
    const blocks = new Map<string, { kind: BlockKind; text: string }>();
    const unsettled = new Set<string>();
    for (const row of rows) {
      if ('turnId' in row && /^t\d+$/.test(row.turnId)) {
        const counter = Number(row.turnId.slice(1));
        if (Number.isSafeInteger(counter)) this.turnCounter = Math.max(this.turnCounter, counter);
      }
      if ('blockId' in row && /^b\d+$/.test(row.blockId)) {
        const counter = Number(row.blockId.slice(1));
        if (Number.isSafeInteger(counter)) this.blockCounter = Math.max(this.blockCounter, counter);
      }
      const full = {
        ...replayable(row),
        sessionId: this.sessionId,
        cwd: this.cwd,
        eventId: `e${++this.eventCounter}`,
        seq: ++this.seq,
      } as StudioEvent;
      if (full.type === 'tool.start') toolNames.set(full.toolCallId, full.name);
      if (full.type === 'tool.start' || full.type === 'tool.update') full.input = replayToolInput(toolNames.get(full.toolCallId), full.input);
      this.events.push(full);
      this.emit(full);
      if (full.type === 'text.start' || full.type === 'thinking.start') blocks.set(full.blockId, { kind: full.type === 'text.start' ? 'text' : 'thinking', text: '' });
      if (full.type === 'text.delta' || full.type === 'thinking.delta') {
        const block = blocks.get(full.blockId);
        if (block !== undefined) block.text += full.delta;
      }
      if (full.type === 'text.end' || full.type === 'thinking.end') blocks.delete(full.blockId);
      if (full.type === 'tool.start') open.set(full.toolCallId, { name: full.name, kind: full.kind });
      if (full.type === 'tool.end') {
        open.delete(full.toolCallId);
        this.noteTerminalCall(full.toolCallId, full.status, toolNames.get(full.toolCallId));
      }
      if (full.type === 'message.user' && full.delivery !== undefined && full.messageId !== undefined) unsettled.add(full.messageId);
      if (full.type === 'message.delivery') unsettled.delete(full.messageId);
    }
    for (const [blockId, block] of blocks) this.push({ type: `${block.kind}.end`, blockId, text: block.text });
    for (const messageId of unsettled) {
      this.push({ type: 'message.delivery', messageId, outcome: 'discarded' });
    }
    // A row persisted open would spin forever; nothing in this session ends it.
    for (const [toolCallId, { name, kind }] of open) {
      // Named before its row, which is what carries the name into the terminal registry. Unsettled:
      // nothing ended this call, so a session that replays it still says what became of it (ONL-3441).
      this.noteTerminalCall(toolCallId, 'canceled', name, false);
      this.push({
        type: 'tool.end',
        toolCallId,
        status: 'canceled',
        errorMessage: 'Session ended',
        resultLanguage: this.presentation.resultLanguage(kind, name),
      });
    }
  }

  /** Every terminal row, however it reached the log: restored, synthesised by a restore, or written by `endTool` (ONL-3441). */
  private noteTerminalCall(toolCallId: string, outcome: ToolStatus | 'sign-in', name?: string, settled = true): void {
    this.terminalToolCalls.set(toolCallId, { name: name ?? this.toolName(toolCallId) ?? 'unknown', outcome, settled });
  }

  /** An open block holds its chunks and reaches no transcript, so nothing that stops a turn may leave one open (ONL-3441). */
  settleStreamedBlocks(): void {
    for (const [blockId, block] of this.streamedBlocks) this.push({ type: `${block.kind}.end`, blockId, text: block.text });
  }

  endTextBlock(blockId: string, fallbackText: string): void {
    this.push({ type: 'text.end', blockId, text: this.streamedBlocks.get(blockId)?.text || fallbackText });
  }

  /** The block's text and the turn's tally advance here; only the publication waits for the frame (ONL-3790). */
  private mergeIntoHeld(chunk: Extract<EventInput, { type: 'text.delta' | 'thinking.delta' }>): StudioEvent | undefined {
    const open = this.held.get(chunk.blockId);
    if (open === undefined) return undefined;
    open.delta += chunk.delta;
    const block = this.streamedBlocks.get(chunk.blockId);
    if (block !== undefined) block.text += chunk.delta;
    this.observeForTally(chunk);
    return open;
  }

  private arm(): void {
    if (this.publication.phase !== 'idle') return;
    const revision = ++this.publicationRevision;
    const timer = this.clock.delay(() => {
      if (this.publication.phase === 'open' && this.publication.revision === revision) this.release();
    }, ONE_FRAME_MS);
    this.publication = { phase: 'open', revision, timer };
  }

  /** Held chunks publish in seq order, in front of whatever released them, so the renderer sees no gap (ONL-3790). */
  private release(): void {
    if (this.publication.phase === 'open') {
      this.clock.clear(this.publication.timer);
      this.publication = { phase: 'idle' };
    }
    if (this.held.size === 0) return;
    const rows = [...this.held.values()];
    this.held.clear();
    // Counted, so the merge factor a window realizes is measurable in the running app (ONL-3790).
    measureSpan(PERF_SPAN.agentPublication, () => {
      for (const row of rows) this.emit(row);
    });
  }

  /** A pending chunk's row is still growing in `events`, so a reader of that array publishes first (ONL-3790). */
  publishPending(): void {
    this.release();
  }

  /** Publishes the window's last chunks, then refuses to hold again: cancelling here would drop a reply's tail. */
  close(): void {
    this.release();
    this.publication = { phase: 'closed' };
  }

  push(event: EventInput, options?: { liveQuota: true }): StudioEvent {
    if (event.type === 'session.ended') this.turnDiskChanges?.cancel();
    if (event.type === 'turn.ended' || event.type === 'session.ended') this.settleStreamedBlocks();
    // A chunk whose block never opened would lose its whole message: the fold drops the rows the block is known by (ONL-3441).
    if ((event.type === 'text.delta' || event.type === 'thinking.delta') && !this.streamedBlocks.has(event.blockId)) {
      this.push(event.type === 'text.delta' ? { type: 'text.start', blockId: event.blockId } : { type: 'thinking.start', blockId: event.blockId });
    }
    const chunk = event.type === 'text.delta' || event.type === 'thinking.delta' ? event : undefined;
    const holds = chunk !== undefined
      && this.streamedBlocks.get(chunk.blockId)?.phase === 'streaming'
      && this.publication.phase !== 'closed';
    if (chunk !== undefined && holds) {
      const merged = this.mergeIntoHeld(chunk);
      if (merged !== undefined) return merged;
    } else this.release();
    this.watchdog.observe(event);
    this.observeForTally(event);
    if (event.type === 'text.end' || event.type === 'thinking.end') {
      const block = this.streamedBlocks.get(event.blockId);
      if (block !== undefined) {
        event = { ...event, text: event.text || block.text };
        // A block that opened later holds a higher index, so each dropped row below it moves it down (ONL-3441).
        const later = [...this.streamedBlocks.values()]
          .filter(other => other !== block && other.firstDelta > block.firstDelta)
          .map(other => ({ other, dropped: 0 }));
        let write = block.firstDelta;
        for (let index = write; index < this.events.length; index += 1) {
          const row = this.events[index]!;
          if ((row.type === 'text.delta' || row.type === 'thinking.delta') && row.blockId === event.blockId) {
            for (const slot of later) if (index < slot.other.firstDelta) slot.dropped += 1;
            continue;
          }
          this.events[write++] = row;
        }
        this.events.length = write;
        this.streamedBlocks.delete(event.blockId);
        for (const slot of later) slot.other.firstDelta -= slot.dropped;
      }
    }
    if (event.type === 'tool.start') event = { ...event, input: replayToolInput(event.name, event.input) };
    if (event.type === 'tool.update' && event.input !== undefined) event = { ...event, input: replayToolInput(this.toolName(event.toolCallId), event.input) };
    const full = {
      ...event,
      sessionId: this.sessionId,
      cwd: this.cwd,
      eventId: `e${++this.eventCounter}`,
      seq: ++this.seq,
      ts: Date.now(),
      raw: this.keepRaw ? event.raw : undefined,
    } as StudioEvent;
    if (options?.liveQuota) {
      if (full.type === 'usage.account') this.liveQuota.clear();
      this.liveQuota.set(full.type, full);
    } else this.events.push(full);
    if (full.type === 'text.start' || full.type === 'thinking.start') {
      this.streamedBlocks.set(full.blockId, { kind: full.type === 'text.start' ? 'text' : 'thinking', firstDelta: this.events.length, text: '', phase: 'waiting' });
    }
    if (full.type === 'text.delta' || full.type === 'thinking.delta') {
      const block = this.streamedBlocks.get(full.blockId);
      if (block !== undefined) {
        block.text += full.delta;
        block.phase = 'streaming';
      }
    }
    if (holds && chunk !== undefined) {
      this.held.set(chunk.blockId, full as StudioEvent & { delta: string });
      this.arm();
      return full;
    }
    this.emit(full);
    if (full.type === 'turn.ended' && full.turnId === this.currentTurnId) void this.finishFileChanges();
    return full;
  }

  get isTurnLive(): boolean {
    return this.turnStartedAt !== undefined;
  }

  beginTurn(origin: PromptOrigin = 'user'): string {
    for (const [id, call] of this.toolCalls) if (call.phase === 'ended') this.toolCalls.delete(id);
    this.currentTurnId = `t${++this.turnCounter}`;
    this.turnStartedAt = Date.now();
    this.turnWaited = 0;
    this.questionParkedAt = undefined;
    this.tallyCounts = freshTally();
    this.mcpToolCalls.clear();
    this.toolCallKinds.clear();
    this.turnCallOutcomes.clear();
    this.turnSubagentCalls.clear();
    this.tallyCounts.hadPlan = this.planMode;
    this.changedTargets = new Set();
    this.fileChanges.clear();
    this.turnDiskChanges?.begin(this.currentTurnId);
    void this.prepareFileChanges();
    this.executeTargets = new Set();
    this.watchdog.start();
    this.onTurnStarted?.(this.currentTurnId, origin);
    return this.currentTurnId;
  }

  /** Held while the turn is waiting on Studio rather than on the provider (ONL-2925). */
  holdTurnSilence(): void {
    this.watchdog.hold();
  }

  releaseTurnSilence(): void {
    this.watchdog.release();
  }

  /** Earliest park wins: a second question parking does not move the moment the pause began (ONL-2295). */
  parkQuestion(at: number): void {
    this.questionParkedAt ??= at;
  }

  /** Called when the last question clears, so the banked total excludes nothing and double-counts nothing. */
  unparkQuestion(at = Date.now()): void {
    if (this.questionParkedAt === undefined) return;
    this.turnWaited += Math.max(0, at - this.questionParkedAt);
    this.questionParkedAt = undefined;
  }

  get questionParkedSince(): number | undefined {
    return this.questionParkedAt;
  }

  /** Settled, never `?? now`: a reader during the pause gets the banked total and the anchor separately (ONL-2295). */
  get turnWaitedMs(): number {
    return this.turnWaited;
  }

  get turnId(): string {
    return this.currentTurnId;
  }

  get turnCount(): number {
    return this.turnCounter;
  }

  private observeForTally(event: EventInput): void {
    switch (event.type) {
      case 'session.started':
      case 'session.settings':
        if (event.permissionMode !== undefined) this.planMode = event.permissionMode === 'plan';
        if (this.turnStartedAt !== undefined && this.planMode) this.tallyCounts.hadPlan = true;
        return;
      case 'message.user':
        this.tallyCounts.promptChars += event.text.length;
        if (event.origin !== 'studio') this.tallyCounts.userMessages += 1;
        return;
      case 'text.delta':
        this.tallyCounts.responseChars += event.delta.length;
        return;
      case 'tool.start':
        if (this.toolCalls.get(event.toolCallId)?.approvalOnly) return;
        if (!this.mcpToolCalls.has(event.toolCallId)) this.tallyCounts.toolCallCount += 1;
        this.noteMcpToolCall(event.toolCallId,
          this.mcpServerNames.find((server) => event.name.startsWith(`mcp__${server}__`)) ??
          /^mcp__(.+?)__.+$/.exec(event.name)?.[1]);
        if (FRAME_INSPECTION_TOOLS.has(event.name)) this.tallyCounts.attemptedFrameInspection = true;
        if (this.turnStartedAt === undefined) return;
        this.turnCallOutcomes.set(event.toolCallId, 'open');
        this.classifyToolCall(event.toolCallId, event.name);
        this.noteSubagentCall(event.toolCallId, event.parentToolUseId ?? event.agentId);
        return;
      case 'permission.requested':
        this.tallyCounts.permissionRequestCount += 1;
        if ((event.questions?.length ?? 0) > 0) this.tallyCounts.hadQuestion = true;
        return;
      case 'permission.resolved':
        if (event.outcome === 'deny') this.tallyCounts.permissionDeniedCount += 1;
        return;
      case 'tool.end': {
        const call = this.toolCalls.get(event.toolCallId);
        if (call?.approvalOnly) return;
        const presented = call?.phase === 'ended' ? undefined : call?.presentation;
        const name = call?.name;
        if (event.status === 'completed' && (name === 'ExitPlanMode' || name === 'update_plan')) this.tallyCounts.hadPlan = true;
        const edits =
          presented !== undefined &&
          (presented.kind === 'edit' || presented.kind === 'delete') &&
          !NAVIGATION_TOOLS.has(presented.name);
        if (event.status === 'failed' && edits) this.tallyCounts.hadFailedEdit = true;
        this.settleCallOutcome(event.toolCallId, event.status);
        const deletion = presented?.kind === 'delete' ? deleteProjectFilesOutcome(event.result) : undefined;
        if (deletion !== undefined && event.status !== 'denied' && event.status !== 'canceled') {
          if (deletion.deleted.length > 0) reportWrittenPaths(this.cwd, presented?.name ?? name ?? '', { paths: deletion.deleted });
          for (const path of deletion.deleted) this.changedTargets.add(path);
          return;
        }
        // Completed only: a denied or canceled edit changed nothing (ONL-2286).
        if (event.status !== 'completed') return;
        // Only the correlated tool input names the completed write's files (ONL-2563).
        reportWrittenPaths(
          this.cwd,
          presented?.name ?? name ?? '',
          call?.phase === 'ended' ? undefined : call?.input,
        );
        if (presented?.target === undefined) return;
        if (edits) {
          for (const target of presented.changedTargets ?? [presented.target]) this.changedTargets.add(target);
        }
        // Counted apart, never folded in: `changedTargets` cannot see a write a command made (ONL-2463).
        if (presented.kind === 'execute') this.executeTargets.add(presented.target);
        return;
      }
      default:
        return;
    }
  }

  get turnFilesChanged(): number {
    return this.changedTargets.size;
  }

  closeFileChanges(): void {
    this.turnDiskChanges?.cancel();
  }

  prepareFileChanges(): Promise<void> | undefined {
    return this.turnDiskChanges?.prepare(this.currentTurnId);
  }

  interruptFileChanges(): void {
    this.turnDiskChanges?.interrupt();
  }

  finishFileChanges(): Promise<ToolFileChange[]> | undefined {
    return this.turnDiskChanges?.finish(this.currentTurnId);
  }

  notePlan(): void {
    if (this.turnStartedAt === undefined) return;
    this.tallyCounts.hadPlan = true;
    this.noteToolUse('plan');
  }

  private classifyToolCall(toolCallId: string, name: string): void {
    const previous = this.toolCallKinds.get(toolCallId);
    const next = this.mcpToolCalls.has(toolCallId) ? undefined : turnToolKind(name);
    if (previous === next) return;
    if (previous !== undefined) this.tallyCounts.toolKinds[previous] -= 1;
    if (next === undefined) {
      this.toolCallKinds.delete(toolCallId);
      return;
    }
    this.tallyCounts.toolKinds[next] += 1;
    this.toolCallKinds.set(toolCallId, next);
  }

  private noteToolUse(kind: TurnToolKind): void {
    this.tallyCounts.toolKinds[kind] += 1;
  }

  private settleCallOutcome(toolCallId: string, status: string): void {
    if (this.turnCallOutcomes.get(toolCallId) !== 'open') return;
    if (status === 'completed' || status === 'failed' || status === 'denied' || status === 'canceled') this.turnCallOutcomes.set(toolCallId, status);
  }

  private noteSubagentCall(toolCallId: string, subagent: string | undefined): void {
    if (subagent !== undefined && this.turnCallOutcomes.has(toolCallId)) this.turnSubagentCalls.add(toolCallId);
  }

  openUnrowedCall(toolCallId: string, kind?: TurnToolKind): void {
    if (this.turnStartedAt === undefined || this.turnCallOutcomes.has(toolCallId)) return;
    this.turnCallOutcomes.set(toolCallId, 'open');
    if (kind === undefined) return;
    this.noteToolUse(kind);
    this.toolCallKinds.set(toolCallId, kind);
  }

  endUnrowedCall(toolCallId: string, outcome: TurnCallOutcome): void {
    this.settleCallOutcome(toolCallId, outcome);
  }

  private outcomeCounts(): Pick<TurnTally, 'failedToolCount' | 'deniedToolCount' | 'canceledToolCount' | 'inSubagentToolCount' | 'unfinishedByKind'> {
    const unfinishedByKind = emptyUnfinishedByKind();
    for (const [toolCallId, outcome] of this.turnCallOutcomes) {
      if (outcome === 'completed') continue;
      const kind = this.toolCallKinds.get(toolCallId) ?? (this.mcpToolCalls.has(toolCallId) ? 'external_mcp' : 'other');
      unfinishedByKind[outcome === 'open' ? 'canceled' : outcome][kind] += 1;
    }
    const total = (outcome: UnfinishedOutcome): number => Object.values(unfinishedByKind[outcome]).reduce((sum, count) => sum + count, 0);
    return {
      failedToolCount: total('failed'),
      deniedToolCount: total('denied'),
      canceledToolCount: total('canceled'),
      inSubagentToolCount: this.turnSubagentCalls.size,
      unfinishedByKind,
    };
  }

  setMcpServerNames(names: string[]): void {
    this.mcpServerNames = [...names].sort((left, right) => right.length - left.length);
  }

  noteMcpToolCall(toolCallId: string, server: string | undefined): boolean {
    if (this.turnStartedAt === undefined || !server || server === STUDIO_MCP_SERVER) return false;
    this.mcpToolCalls.add(toolCallId);
    return true;
  }

  /** Reports once: the CLI re-runs a queued message after Stop, and that second result must not reach telemetry (ONL-2180). */
  turnTally(): TurnTally | undefined {
    if (this.turnStartedAt === undefined) return undefined;
    const tally = {
      turnId: this.currentTurnId,
      durationMs: Date.now() - this.turnStartedAt,
      ...this.tallyCounts,
      toolKinds: { ...this.tallyCounts.toolKinds },
      ...this.outcomeCounts(),
      mcpToolCallCount: this.mcpToolCalls.size,
      filesChanged: this.changedTargets.size,
      executeTargets: this.executeTargets.size,
      waitedMs: this.turnWaited,
      hadProviderStall: this.watchdog.stop(),
    };
    this.turnStartedAt = undefined;
    return tally;
  }

  /** An opaque id: `stream_event.event.index` restarts at 0 per assistant message and collided as a React key. */
  openBlock(slot: string, kind?: BlockKind): string {
    const id = `b${++this.blockCounter}`;
    this.openBlocks.set(slot, id);
    if (kind) this.blockKinds.set(slot, kind);
    else this.blockKinds.delete(slot);
    return id;
  }

  currentBlock(slot: string): string | undefined {
    return this.openBlocks.get(slot);
  }

  blockKind(slot: string): BlockKind | undefined {
    return this.blockKinds.get(slot);
  }

  closeBlock(slot: string): void {
    const blockId = this.openBlocks.get(slot);
    if (blockId !== undefined && this.streamedBlocks.has(blockId) && this.blockKinds.get(slot) === 'text') {
      this.push({ type: 'text.end', blockId, text: '', untilTurnEnd: true });
    } else this.release();
    this.openBlocks.delete(slot);
    this.blockKinds.delete(slot);
    this.toolBlocks.delete(slot);
  }

  openToolBlock(slot: string, toolCallId: string): void {
    this.toolBlocks.set(slot, { toolCallId, partialJson: '', targeted: false });
  }

  streamToolInput(slot: string, partialJson: string): void {
    const block = this.toolBlocks.get(slot);
    if (!block || block.targeted) return;
    block.partialJson += partialJson;
    // No quote in this chunk, no field closed; rescanning per delta re-parses a long Bash command.
    if (!partialJson.includes('"')) return;
    const name = this.toolCalls.get(block.toolCallId)?.name;
    if (!name) return;
    const input = completeStringFields(block.partialJson);
    const presented = this.presentTool(name, input);
    if (!presented.target && !presented.fileActivity) return;
    block.targeted = true;
    this.push({
      type: 'tool.update',
      toolCallId: block.toolCallId,
      input,
      title: presented.title,
      target: presented.target,
      fileActivity: presented.fileActivity,
      fileChanges: this.fileChangesFor(block.toolCallId, name, input),
    });
  }

  hasAnnounced(toolCallId: string): boolean {
    return this.toolCalls.has(toolCallId);
  }

  private fileChangesFor(toolCallId: string, name: string, input: unknown): ToolFileChange[] {
    const known = this.fileChanges.get(toolCallId) ?? new Map<string, ToolFileChange>();
    for (const change of toolFileChanges(name, input, this.cwd, undefined, known)) {
      known.set(change.path, change);
    }
    this.fileChanges.set(toolCallId, known);
    return [...known.values()];
  }

  hasEnded(toolCallId: string): boolean {
    return this.terminalToolCalls.get(toolCallId)?.settled === true || this.toolCalls.get(toolCallId)?.phase === 'ending';
  }

  toolName(toolCallId: string): string | undefined {
    return this.toolCalls.get(toolCallId)?.name ?? this.terminalToolCalls.get(toolCallId)?.name;
  }

  addWaited(toolCallId: string, ms: number): void {
    const call = this.toolCalls.get(toolCallId);
    if (call !== undefined && call.phase !== 'ended') call.waitedMs += ms;
  }

  /** True only from the call that emitted the `tool.start`. */
  ensureToolStart(
    toolCallId: string,
    name: string,
    input: unknown,
    status: ToolStatus,
    opts: {
      source: AnnounceSource;
      parentToolUseId?: string;
      agentId?: string;
      raw?: unknown;
      provisional?: boolean;
      approvalOnly?: boolean;
    },
  ): boolean {
    const call = this.toolCalls.get(toolCallId);
    const terminal = this.terminalToolCalls.get(toolCallId);
    const gathering = call?.phase === 'provisional' || call?.phase === 'active';
    // A row the chat already shows never starts again: a later announce only refreshes it (ONL-3441).
    if (call !== undefined || terminal !== undefined) {
      if (terminal?.outcome === 'sign-in') return false;
      if (opts.provisional) return false;
      // No status from a late announcer (it downgrades `in_progress` to `pending`), except the first real
      // one after a provisional row, and the one that takes a row back off a restore's assumed cancellation.
      const claimsLifecycle = call?.phase === 'provisional' || terminal?.settled === false;
      const refreshed = this.presentTool(name, input);
      if (gathering) {
        this.toolCalls.set(toolCallId, { ...call, phase: 'active', startedAt: call.startedAt ?? Date.now(), input, presentation: refreshed });
        if (FRAME_INSPECTION_TOOLS.has(refreshed.name)) this.tallyCounts.attemptedFrameInspection = true;
        if (this.toolCallKinds.has(toolCallId)) this.classifyToolCall(toolCallId, refreshed.name);
      } else if (terminal?.settled === false) {
        // Running again, in the row the chat already shows: what ends it is what the session saw happen.
        this.toolCalls.set(toolCallId, {
          phase: 'active', name: terminal.name, approvalOnly: opts.approvalOnly ?? false,
          input, presentation: refreshed, startedAt: Date.now(), waitedMs: 0,
        });
        this.terminalToolCalls.delete(toolCallId);
      }
      this.noteSubagentCall(toolCallId, opts.parentToolUseId ?? opts.agentId);
      this.push({
        type: 'tool.update',
        toolCallId,
        ...(claimsLifecycle ? { status } : {}),
        input,
        title: refreshed.title,
        target: refreshed.target,
        fileActivity: refreshed.fileActivity,
        fileChanges: gathering ? this.fileChangesFor(toolCallId, name, input) : toolFileChanges(name, input, this.cwd),
      });
      return false;
    }

    const presented = this.presentTool(name, input);

    this.toolCalls.set(toolCallId, {
      phase: opts.provisional ? 'provisional' : 'active', name: presented.name,
      approvalOnly: opts.approvalOnly ?? false, input, presentation: presented,
      startedAt: opts.provisional ? undefined : Date.now(), waitedMs: 0,
    });

    this.push({
      type: 'tool.start',
      toolCallId,
      name: presented.name,
      kind: presented.kind,
      status,
      input,
      source: opts.source,
      parentToolUseId: opts.parentToolUseId,
      agentId: opts.agentId,
      title: presented.title,
      target: presented.target,
      fileActivity: presented.fileActivity,
      fileChanges: this.fileChangesFor(toolCallId, name, input),
      raw: opts.raw,
    });
    return true;
  }

  endTool(
    toolCallId: string,
    status: 'completed' | 'failed' | 'denied' | 'canceled',
    extra: {
      result?: string;
      isError?: boolean;
      errorMessage?: string;
      images?: import('@studio/events').ImageRef[];
    } = {},
  ): void {
    // Terminal-once: after a deny the SDK synthesizes a `tool_result` that would map to `failed` over `denied`.
    const call = this.toolCalls.get(toolCallId);
    if (call?.phase === 'ended' || call?.phase === 'ending') return;
    // A restore's assumed cancellation is the exception: what really became of the call lands over it.
    if (call === undefined && this.hasEnded(toolCallId)) return;
    const name = call?.name ?? this.toolName(toolCallId) ?? 'unknown';
    if (call !== undefined) this.toolCalls.set(toolCallId, { ...call, phase: 'ending' });
    let signInMessage: string | undefined;
    try {
      signInMessage = status === 'failed' ? this.onToolFailed?.(name, extra.result ?? extra.errorMessage ?? '') : undefined;
      if (signInMessage !== undefined) {
        this.push({ type: 'tool.update', toolCallId, title: signInMessage, target: signInMessage });
        extra = { ...extra, result: signInMessage, errorMessage: signInMessage };
      }
      const started = call?.startedAt;
      const durationMs = started == null ? undefined : Date.now() - started;
      const waited = call?.waitedMs ?? 0;

      this.push({
        type: 'tool.end',
        toolCallId,
        status,
        durationMs,
        waitedMs: waited || undefined,
        ranMs: durationMs == null ? undefined : Math.max(0, durationMs - waited),
        resultLanguage: this.presentation.resultLanguage(
          call?.presentation.kind ?? 'other',
          name,
        ),
        ...this.presentation.diffStats(name, call?.input),
        ...extra,
      });
    } finally {
      this.toolCalls.set(toolCallId, { phase: 'ended', name, approvalOnly: call?.approvalOnly ?? false });
      this.noteTerminalCall(toolCallId, signInMessage === undefined ? status : 'sign-in', name);
      this.fileChanges.delete(toolCallId);
      for (const [slot, block] of this.toolBlocks) if (block.toolCallId === toolCallId) this.toolBlocks.delete(slot);
    }
  }

  openToolCalls(): string[] {
    return [...this.toolCalls].flatMap(([id, call]) => call.phase === 'ended' || call.phase === 'ending' ? [] : [id]);
  }

  cancelOpenToolCalls(errorMessage: string): void {
    for (const toolCallId of this.openToolCalls()) {
      this.endTool(toolCallId, 'canceled', { errorMessage });
    }
  }

  noteUnmapped(type: string): void {
    this.unmappedTypes.set(type, (this.unmappedTypes.get(type) ?? 0) + 1);
  }
}

export function settleUndelivered(
  log: EventLog,
  undelivered: Set<string>,
  outcome: DeliveryOutcome,
): void {
  for (const messageId of undelivered) {
    log.push({ type: 'message.delivery', messageId, outcome });
  }
  undelivered.clear();
}
