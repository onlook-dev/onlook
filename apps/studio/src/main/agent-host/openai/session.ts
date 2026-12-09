import {
  modelSelectionFor,
  pickedModel,
  type EffortLevel,
  type MidTurnPolicy,
  type ModelSelection,
  type PermissionMode,
  type PermissionOutcome,
  type PromptAttachment,
  type PromptOrigin,
  type AgentConnection,
  type QuestionAnswers,
  type SessionErrorCode,
  type StudioEvent,
  type TurnTokens,
  type WelcomeProject,
} from '@studio/events';
import { t } from '@studio/i18n';
import { briefing } from '../../../instructions/context.js';
import { sessionBriefingContext } from '../briefing-context.js';
import type { AgentBackend, BackendState, ModelPick, SessionHarness } from '../backend.js';
import { EventLog, type SessionEndSummary, type TurnSummary } from '../event-log.js';
import { CLAUDE_PRESENTATION } from '../reduce.js';
import { APPSERVER_APPROVAL_TOOLS, appServerToolRunner, appServerToolSpecs, type DynamicToolResult } from '../appserver/tools.js';
import { STUDIO_MCP_SERVER } from '../tool-names.js';
import type { StudioToolSinks } from '../studio-tools.js';
import { readProjectAttachment } from '../../images/store.js';
import {
  OpenAiRequestError,
  streamChat,
  type ChatContentPart,
  type ChatMessage,
  type ChatToolCall,
  type ChatToolSpec,
} from './client.js';
import { localToolDefinitions, type LocalToolDefinition } from './workspace-tools.js';

export interface OpenAiSessionOptions {
  cwd: string;
  /** The stored endpoint, read again each turn so Settings takes effect without a new chat. */
  provider?: () => { baseUrl: string; model: string; models: string[] };
  baseUrl?: string;
  model?: string;
  /** Read at each attempt, so replacing the key never needs a new session. */
  apiKey: () => string | undefined;
  models?: readonly string[];
  fetchImpl?: typeof fetch;
  onEvent: (event: StudioEvent) => void;
  onState: (state: BackendState) => void;
  onConnection: (state: AgentConnection) => void;
  onTurnEnded?: (summary: TurnSummary) => void;
  onTurnStarted?: (turnId: string, origin: PromptOrigin) => void;
  onTurnStalled?: (turnId: string, silentMs: number) => void;
  onEnded?: (end: SessionEndSummary) => void;
  onError?: (code: SessionErrorCode, apiErrorStatus: number | null) => void;
  restoredEvents?: readonly StudioEvent[];
  workspace?: WelcomeProject;
  starter?: { paragraph: string };
  tools?: StudioToolSinks;
}

const MAX_ROUNDS = 50;
const PERMISSION_MODES: readonly PermissionMode[] = ['default'];

type PendingApproval = {
  resolve: (outcome: 'allow_once' | 'allow_always' | 'reject_once') => void;
};

export class OpenAiSession implements AgentBackend {
  readonly id = `o${Date.now().toString(36)}`;
  readonly harness: SessionHarness = 'openai';
  readonly cwd: string;

  private readonly log: EventLog;
  private readonly opts: OpenAiSessionOptions;
  private readonly localTools: LocalToolDefinition[];
  private readonly localByName: Map<string, LocalToolDefinition>;
  private readonly studioRunner?: (tool: string, args: unknown) => Promise<DynamicToolResult>;
  private readonly studioSpecs: ChatToolSpec[];
  private readonly allowedForSession = new Set<string>();
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private messages: ChatMessage[] = [];
  private modelSelection: ModelSelection;
  private readonly systemPrompt?: string;
  private streaming = false;
  private live = false;
  private failed = false;
  private closed = false;
  private abort?: AbortController;
  private turnOrigin: PromptOrigin = 'user';
  private readonly createdAt = Date.now();
  private lastState?: BackendState;
  private lastUsage?: TurnTokens;
  private approvalCounter = 0;
  private settingsKey = '';

  constructor(options: OpenAiSessionOptions) {
    this.opts = options;
    this.cwd = options.cwd;
    const initialModel = options.model !== undefined && options.model !== ''
      ? options.model
      : options.provider?.().model;
    this.modelSelection = modelSelectionFor(initialModel === '' ? undefined : initialModel);
    this.localTools = localToolDefinitions(options.cwd);
    this.localByName = new Map(this.localTools.map((tool) => [tool.name, tool]));
    this.studioSpecs = options.tools === undefined ? [] : appServerToolSpecs(options.tools).map((spec) => ({
      type: 'function' as const,
      function: { name: spec.name, description: spec.description, parameters: spec.inputSchema },
    }));
    this.studioRunner = options.tools === undefined
      ? undefined
      : appServerToolRunner(options.tools, () => this.abort?.signal);
    this.messages = rebuildMessages(options.restoredEvents ?? []);
    this.systemPrompt = briefing(options.workspace, {
      ...sessionBriefingContext('openai', options.cwd),
      ...(options.starter === undefined ? {} : { starter: options.starter }),
    });
    this.log = new EventLog({
      sessionId: this.id,
      cwd: this.cwd,
      emit: options.onEvent,
      onTurnStarted: options.onTurnStarted,
      onTurnStalled: options.onTurnStalled,
      presentation: CLAUDE_PRESENTATION,
    });
  }

  private provider(): { baseUrl: string; model: string; models: readonly string[] } {
    const live = this.opts.provider?.();
    return {
      baseUrl: live?.baseUrl ?? this.opts.baseUrl ?? '',
      model: live?.model ?? this.opts.model ?? '',
      models: live?.models ?? this.opts.models ?? [],
    };
  }

  get events(): readonly StudioEvent[] { return this.log.events; }
  get isRestoringTranscript(): boolean { return this.log.isRestoringTranscript; }
  get storedRows(): number { return this.log.storedRows; }
  get isStreaming(): boolean { return this.streaming; }
  get midTurn(): MidTurnPolicy { return 'refuse'; }
  get needsAttention(): boolean { return this.pendingApprovals.size > 0; }
  get questionParkedSince(): number | undefined { return undefined; }
  get turnWaitedMs(): number { return 0; }
  get isTurnLive(): boolean { return this.live; }
  get lastSeq(): number { return this.log.lastSeq; }
  get transcriptPath(): string | undefined { return undefined; }

  eventsSince(sinceSeq?: number): StudioEvent[] { return this.log.since(sinceSeq); }

  welcome(workspace: WelcomeProject): void {
    this.log.push({ type: 'session.welcome', workspace });
  }

  open(): void {
    if (this.opts.restoredEvents !== undefined && this.opts.restoredEvents.length > 0) this.log.restore(this.opts.restoredEvents);
    this.log.push({
      type: 'session.started',
      cwd: this.cwd,
      modelSelection: this.modelSelection,
      harnessId: 'openai',
      permissionMode: 'default',
    });
    const key = this.opts.apiKey();
    if (key === undefined || key === '') {
      this.opts.onConnection({ status: 'unauthenticated', harness: 'openai', detail: t('chat.openai.notConfigured') });
      this.announceSettings();
      this.emitState(true);
      return;
    }
    this.opts.onConnection({ status: 'ok', harness: 'openai' });
    this.announceSettings();
    this.emitState(true);
  }

  /** Settings can land after this chat opened; the picker rereads when either list or default moves. */
  private announceSettings(): void {
    const provider = this.provider();
    const key = `${provider.model}\u0000${provider.models.join('\u0000')}`;
    if (key === this.settingsKey) return;
    this.settingsKey = key;
    const chosen = pickedModel(this.modelSelection);
    if ((this.modelSelection.kind === 'default' || chosen === '') && provider.model !== '') {
      this.modelSelection = { kind: 'default', resolved: provider.model };
    }
    this.log.push({
      type: 'session.settings',
      models: this.catalog(),
      modelSelection: this.modelSelection,
      permissionMode: 'default',
      permissionModes: [...PERMISSION_MODES],
    });
  }

  private catalog() {
    return this.provider().models.map((model) => ({ value: model, displayName: model }));
  }

  prompt(text: string, attachments: PromptAttachment[] = [], context?: string, origin: PromptOrigin = 'user'): boolean {
    if (this.closed || this.streaming) return false;
    const key = this.opts.apiKey();
    const provider = this.provider();
    const model = pickedModel(this.modelSelection) ?? provider.model;
    if (key === undefined || key === '' || model === '' || provider.baseUrl === '') {
      this.log.push({ type: 'session.error', message: t('chat.openai.notConfigured'), code: 'unauthenticated' });
      this.opts.onConnection({ status: 'unauthenticated', harness: 'openai', detail: t('chat.openai.notConfigured') });
      return false;
    }

    this.announceSettings();
    const turnId = this.log.beginTurn(origin);
    this.log.push({ type: 'turn.started', turnId });
    this.log.push({ type: 'message.user', turnId, text, origin, ...(context === undefined ? {} : { context }), ...(attachments.length === 0 ? {} : { attachments }) });
    const parts = this.userContent(text, attachments);
    this.messages.push({ role: 'user', content: parts });

    this.turnOrigin = origin;
    this.failed = false;
    this.live = true;
    this.setStreaming(true);
    void this.run(model, key, provider.baseUrl).catch((error: unknown) => this.fail(error));
    return true;
  }

  private userContent(text: string, attachments: readonly PromptAttachment[]): string | ChatContentPart[] {
    const parts: ChatContentPart[] = [];
    const leading: string[] = [text];
    for (const attachment of attachments) {
      const ref = attachment as { id?: unknown; name?: unknown; kind?: unknown; mediaType?: unknown };
      if (typeof ref.id !== 'string') continue;
      const stored = readProjectAttachment(this.cwd, ref.id);
      if (stored === null) continue;
      if (stored.mediaType === 'text/plain') {
        leading.push(`File ${typeof ref.name === 'string' ? ref.name : ref.id}:\n${new TextDecoder().decode(stored.bytes).slice(0, 100_000)}`);
        continue;
      }
      if (stored.mediaType.startsWith('image/')) {
        parts.push({ type: 'image_url', image_url: { url: `data:${stored.mediaType};base64,${Buffer.from(stored.bytes).toString('base64')}` } });
      }
    }
    const body = leading.filter((part) => part !== '').join('\n\n');
    if (parts.length === 0) return body;
    return [{ type: 'text', text: body }, ...parts];
  }

  private async run(model: string, apiKey: string, baseUrl: string): Promise<void> {
    if (this.systemPrompt !== undefined && this.systemPrompt !== '' && this.messages[0]?.role !== 'system') {
      this.messages.unshift({ role: 'system', content: this.systemPrompt });
    }
    const tools: ChatToolSpec[] = [
      ...this.localTools.map((tool) => ({ type: 'function' as const, function: { name: tool.name, description: tool.description, parameters: tool.parameters } })),
      ...this.studioSpecs,
    ];
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      if (this.closed) return;
      this.abort = new AbortController();
      const blockId = this.log.openBlock('assistant');
      this.log.push({ type: 'text.start', blockId });
      const result = await streamChat({
        baseUrl,
        apiKey,
        model,
        messages: this.messages,
        tools,
        signal: this.abort.signal,
        ...(this.opts.fetchImpl === undefined ? {} : { fetchImpl: this.opts.fetchImpl }),
        onText: (delta) => this.log.push({ type: 'text.delta', blockId, delta }),
      });
      this.log.push({ type: 'text.end', blockId, text: result.text });
      this.log.closeBlock('assistant');
      this.lastUsage = tokensOf(result.usage);
      if (this.aborted()) return;

      const calls = result.toolCalls.length === 0 ? [] : result.toolCalls.filter((call) => call.name !== '');
      if (calls.length === 0) {
        this.messages.push({ role: 'assistant', content: result.text === '' ? null : result.text });
        break;
      }
      this.messages.push({
        role: 'assistant',
        content: result.text === '' ? null : result.text,
        tool_calls: calls.map((call) => ({
          id: call.id === '' ? `call_${round}_${Math.random().toString(36).slice(2, 10)}` : call.id,
          type: 'function' as const,
          function: { name: call.name, arguments: call.arguments === '' ? '{}' : call.arguments },
        })),
      });
      for (const call of this.messages.at(-1)!.tool_calls ?? []) {
        const text = await this.callTool(call);
        this.messages.push({ role: 'tool', tool_call_id: call.id, content: text });
        if (this.aborted()) return;
      }
      const key = this.opts.apiKey();
      if (key === undefined || key === '') throw new OpenAiRequestError(t('chat.openai.notConfigured'), null, 'unauthenticated');
    }
    this.finishTurn(undefined, false);
  }

  private aborted(): boolean {
    return this.abort?.signal.aborted === true;
  }

  private wireName(name: string): string {
    return name;
  }

  private bareName(name: string): string {
    const prefix = `mcp__${STUDIO_MCP_SERVER}__`;
    return name.startsWith(prefix) ? name.slice(prefix.length) : name;
  }

  private needsApproval(name: string): boolean {
    const local = this.localByName.get(name);
    if (local !== undefined) return local.approval === 'always';
    return APPSERVER_APPROVAL_TOOLS.includes(name);
  }

  private async callTool(call: ChatToolCall): Promise<string> {
    const toolCallId = call.id;
    const name = this.bareName(call.function.name);
    let args: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(call.function.arguments === '' ? '{}' : call.function.arguments);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
    } catch {
      this.log.ensureToolStart(toolCallId, this.wireName(name), {}, 'in_progress', { source: 'stream' });
      this.log.endTool(toolCallId, 'failed', { errorMessage: 'The tool arguments were not valid JSON.', isError: true, result: 'The tool arguments were not valid JSON.' });
      return 'The tool arguments were not valid JSON.';
    }

    const presented = this.wireName(name);
    const running = !this.needsApproval(name);
    this.log.ensureToolStart(toolCallId, presented, args, running ? 'in_progress' : 'pending', { source: 'stream' });

    if (!running && !this.allowedForSession.has(name)) {
      const allowed = await this.requestApproval(toolCallId, presented, name, args);
      if (!allowed) {
        this.log.endTool(toolCallId, 'denied', { errorMessage: 'The user denied this tool.', result: 'The user denied this tool.' });
        return 'The user denied this tool.';
      }
      this.log.ensureToolStart(toolCallId, presented, args, 'in_progress', { source: 'stream' });
    }

    let result: { text: string; isError?: boolean };
    try {
      const local = this.localByName.get(name);
      if (local !== undefined) {
        if (this.abort === undefined) throw new Error('The turn was stopped.');
        result = await local.run(args, this.abort.signal);
      } else if (this.studioRunner !== undefined) {
        const dynamic = await this.studioRunner(name, args);
        result = { text: textOfBroker(dynamic), ...(dynamic.success ? {} : { isError: true }) };
      } else {
        result = { text: `Onlook has no tool called '${name}'.`, isError: true };
      }
    } catch (error) {
      result = { text: `Onlook could not run ${name}: ${(error as Error).message}`, isError: true };
    }
    this.log.endTool(toolCallId, result.isError === true ? 'failed' : 'completed', { result: result.text, ...(result.isError === true ? { isError: true, errorMessage: result.text } : {}) });
    return result.text;
  }

  private requestApproval(toolCallId: string, presented: string, name: string, input: unknown): Promise<boolean> {
    const requestId = `p${++this.approvalCounter}`;
    this.log.push({
      type: 'permission.requested',
      requestId,
      toolCallId,
      toolName: presented,
      title: name,
      input,
      options: [
        { optionId: 'allow_once', label: t('chat.permission.approve'), kind: 'allow_once' },
        { optionId: 'allow_always', label: t('chat.permission.approveAlways'), kind: 'allow_always' },
        { optionId: 'reject_once', label: t('chat.permission.deny'), kind: 'reject_once' },
      ],
    });
    this.emitState();
    return new Promise<boolean>((resolve) => {
      this.pendingApprovals.set(requestId, {
        resolve: (outcome) => {
          this.pendingApprovals.delete(requestId);
          const resolved: PermissionOutcome = outcome === 'allow_always' ? 'allow_always' : outcome === 'allow_once' ? 'allow_once' : 'deny';
          this.log.push({ type: 'permission.resolved', requestId, toolCallId, outcome: resolved, optionId: outcome });
          if (outcome === 'allow_always') this.allowedForSession.add(name);
          this.emitState();
          resolve(outcome !== 'reject_once');
        },
      });
    });
  }

  respond(requestId: string, optionId: string, _answers?: QuestionAnswers): boolean {
    const pending = this.pendingApprovals.get(requestId);
    if (pending === undefined) return false;
    pending.resolve(optionId === 'allow_always' ? 'allow_always' : optionId === 'allow_once' ? 'allow_once' : 'reject_once');
    return true;
  }

  answerQuestion(): boolean { return false; }
  dismissQuestion(): Promise<boolean> { return Promise.resolve(false); }

  async setPermissionMode(mode: PermissionMode): Promise<boolean> {
    return PERMISSION_MODES.includes(mode);
  }

  async setModel(model: string): Promise<ModelPick> {
    if (this.closed || model.trim() === '') return { accepted: false };
    this.modelSelection = { kind: 'picked', model };
    this.log.push({ type: 'session.settings', modelSelection: this.modelSelection });
    return { accepted: true };
  }

  async setEffort(effort: EffortLevel | null): Promise<void> {
    this.log.push({ type: 'session.settings', effort });
  }

  async interrupt(): Promise<void> {
    this.abort?.abort();
    this.log.cancelOpenToolCalls('Canceled.');
    for (const pending of [...this.pendingApprovals.values()]) pending.resolve('reject_once');
    if (this.live) this.finishTurn('interrupted', false);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.abort?.abort();
    this.log.settleStreamedBlocks();
    this.log.cancelOpenToolCalls('Canceled.');
    for (const pending of [...this.pendingApprovals.values()]) pending.resolve('reject_once');
    const tally = this.log.turnTally();
    if (tally !== undefined) this.opts.onTurnEnded?.({ ...tally, origin: this.turnOrigin, stopReason: 'closed' });
    const reason = this.failed ? 'error' : this.live ? 'interrupted' : 'completed';
    this.log.push({ type: 'session.ended', reason, durationMs: Date.now() - this.createdAt });
    this.opts.onEnded?.({
      reason,
      durationMs: Date.now() - this.createdAt,
      turnCount: this.log.turnCount,
    });
    this.streaming = false;
    this.live = false;
    this.emitState(true);
  }

  private fail(error: unknown): void {
    if (this.closed) return;
    // A Stop already closed the turn; the abort's own rejection is not a second failure.
    if (this.abort?.signal.aborted === true) return;
    if (error instanceof OpenAiRequestError) {
      this.failed = true;
      const message = error.message === '' ? t('chat.openai.requestFailed') : error.message;
      this.log.push({ type: 'session.error', message, code: error.code, ...(error.status === null ? {} : { apiErrorStatus: error.status }) });
      if (error.code === 'unauthenticated') this.opts.onConnection({ status: 'unauthenticated', harness: 'openai', detail: message });
      this.opts.onError?.(error.code, error.status);
      this.finishTurn('error', true);
      return;
    }
    const message = (error as Error)?.message ?? String(error);
    this.failed = true;
    this.log.push({ type: 'session.error', message, code: 'api_error' });
    this.finishTurn('error', true);
  }

  private finishTurn(stopReason: string | undefined, isError: boolean): void {
    this.log.cancelOpenToolCalls('Canceled.');
    const tally = this.log.turnTally();
    if (tally !== undefined) {
      this.log.push({
        type: 'turn.ended',
        turnId: tally.turnId,
        ...(stopReason === undefined ? {} : { stopReason }),
        isError,
        filesChanged: tally.filesChanged,
        ...(this.lastUsage === undefined ? {} : { tokens: this.lastUsage }),
      });
      this.opts.onTurnEnded?.({ ...tally, origin: this.turnOrigin, ...(stopReason === undefined ? {} : { stopReason }) });
    }
    this.lastUsage = undefined;
    this.live = false;
    this.setStreaming(false);
  }

  private setStreaming(value: boolean): void {
    if (this.streaming === value) {
      this.emitState();
      return;
    }
    this.streaming = value;
    this.emitState();
  }

  private emitState(force = false): void {
    const next: BackendState = {
      isStreaming: this.streaming,
      midTurn: 'refuse',
      needsAttention: this.needsAttention,
      isTurnLive: this.live,
    };
    if (!force && this.lastState !== undefined
      && this.lastState.isStreaming === next.isStreaming
      && this.lastState.needsAttention === next.needsAttention
      && this.lastState.isTurnLive === next.isTurnLive) return;
    this.lastState = next;
    this.opts.onState(next);
  }
}

function tokensOf(usage: { promptTokens?: number; completionTokens?: number; totalTokens?: number } | undefined): TurnTokens | undefined {
  if (usage === undefined) return undefined;
  return {
    ...(usage.promptTokens === undefined ? {} : { input: usage.promptTokens }),
    ...(usage.completionTokens === undefined ? {} : { output: usage.completionTokens }),
    ...(usage.totalTokens === undefined ? {} : { total: usage.totalTokens }),
  };
}

function textOfBroker(result: DynamicToolResult): string {
  return result.contentItems.map((item) => item.type === 'inputText' ? item.text : '[image]').join('\n');
}

/** The saved rows are the model's memory too: a resumed session continues the conversation it shows. */
function rebuildMessages(rows: readonly StudioEvent[]): ChatMessage[] {
  const messages: ChatMessage[] = [];
  for (const row of rows) {
    if (row.type === 'message.user') messages.push({ role: 'user', content: row.text });
    else if (row.type === 'text.end' && row.text !== '') messages.push({ role: 'assistant', content: row.text });
    else if (row.type === 'tool.start') {
      messages.push({
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: row.toolCallId,
          type: 'function',
          function: { name: row.name, arguments: JSON.stringify(row.input ?? {}) },
        }],
      });
    } else if (row.type === 'tool.end') {
      messages.push({ role: 'tool', tool_call_id: row.toolCallId, content: row.result ?? row.status });
    }
  }
  return messages;
}
