import { spawnSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import type { Query, SDKUserMessage, query } from '@anthropic-ai/claude-agent-sdk';
import { cleanupTempFixtures, makeDirWithFiles, makeGitRepo, makeStateRoot } from '@studio/fixtures';
import { foldSessionState, type StudioEvent } from '@studio/events';
import { AgentSession } from './session.js';
import { AppServerSession, type SessionTransport } from './appserver/session.js';
import type { TransportHandlers } from './appserver/transport.js';
import type { TurnSummary } from './event-log.js';
import { resetSessionsCache } from './sessions.js';
import { resetTranscriptCache } from './transcript.js';
import { TurnFileChanges } from './turn-file-changes.js';
import { TurnFileIndex } from './turn-file-index.js';

type Outcome = 'completed' | 'failed' | 'interrupted';
type Provider = 'claude' | 'appserver';

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>((settle) => { resolve = settle; });
  return { promise, resolve };
}

const cleanups: (() => void | Promise<void>)[] = [];
const savedStateRoot = process.env['STUDIO_STATE_ROOT'];
const savedFlags = process.env['STUDIO_FLAGS'];

beforeEach(() => {
  process.env['STUDIO_STATE_ROOT'] = makeStateRoot({ name: 'turn-disk-sessions' });
  process.env['STUDIO_FLAGS'] = '';
  resetSessionsCache();
  resetTranscriptCache();
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  jest.restoreAllMocks();
  resetSessionsCache();
  resetTranscriptCache();
  if (savedStateRoot === undefined) delete process.env['STUDIO_STATE_ROOT'];
  else process.env['STUDIO_STATE_ROOT'] = savedStateRoot;
  if (savedFlags === undefined) delete process.env['STUDIO_FLAGS'];
  else process.env['STUDIO_FLAGS'] = savedFlags;
});

afterAll(cleanupTempFixtures);

function holdSnapshots() {
  let baselineReady = false;
  const preparing = deferred<void>();
  const prepared = deferred<void>();
  const finishing = deferred<void>();
  const finished = deferred<void>();
  const ready = deferred<void>();
  const nextReady = deferred<void>();
  const completed = deferred<void>();
  const capture = TurnFileIndex.prototype.capture;
  const prepare = TurnFileChanges.prototype.prepare;
  const finish = TurnFileChanges.prototype.finish;
  let preparations = 0;
  let completions = 0;
  jest.spyOn(TurnFileChanges.prototype, 'prepare').mockImplementation(async function (this: TurnFileChanges, turnId: string) {
    const preparation = ++preparations;
    await prepare.call(this, turnId);
    if (preparation === 1) ready.resolve();
    if (preparation === 2) nextReady.resolve();
  });
  jest.spyOn(TurnFileChanges.prototype, 'finish').mockImplementation(async function (this: TurnFileChanges, turnId: string) {
    const completion = ++completions;
    const files = await finish.call(this, turnId);
    if (completion === 1) completed.resolve();
    return files;
  });
  let captures = 0;
  jest.spyOn(TurnFileIndex.prototype, 'capture').mockImplementation(async function (this: TurnFileIndex) {
    if (captures++ === 0) {
      preparing.resolve();
      await prepared.promise;
      const tree = await capture.call(this);
      baselineReady = true;
      return tree;
    }
    const tree = await capture.call(this);
    finishing.resolve();
    await finished.promise;
    return tree;
  });
  cleanups.push(() => { prepared.resolve(); finished.resolve(); });
  return { preparing, prepared, ready, nextReady, finishing, finished, completed, get baselineReady() { return baselineReady; } };
}

function fakeSdk(onDispatch: (message: SDKUserMessage) => void) {
  const pending: { message: unknown; handled: ReturnType<typeof deferred<void>> }[] = [];
  let wake = deferred<void>();
  let stopped = false;
  let preToolUse!: (input: unknown, id: string) => Promise<unknown>;
  const queryFn = ((args: { prompt: AsyncIterable<SDKUserMessage>; options: { hooks: { PreToolUse: { hooks: typeof preToolUse[] }[] } } }) => {
    preToolUse = args.options.hooks.PreToolUse[0]!.hooks[0]!;
    void (async () => {
      for await (const message of args.prompt) onDispatch(message);
    })();
    return {
      async *[Symbol.asyncIterator]() {
        while (!stopped) {
          const next = pending.shift();
          if (next === undefined) {
            await wake.promise;
            wake = deferred<void>();
            continue;
          }
          yield next.message;
          next.handled.resolve();
        }
      },
      interrupt: async () => {},
      applyFlagSettings: async () => {},
      setMcpPermissionModeOverride: async () => {},
      supportedCommands: async () => [],
      supportedModels: async () => [],
      mcpServerStatus: async () => [],
    } as unknown as Query;
  }) as unknown as typeof query;
  return {
    queryFn,
    beforeTool: () => preToolUse({ tool_name: 'Bash', tool_input: { command }, tool_use_id: 'shell-tool' }, 'shell-tool'),
    send(message: unknown): Promise<void> {
      const handled = deferred<void>();
      pending.push({ message, handled });
      wake.resolve();
      return handled.promise;
    },
    stop() { stopped = true; wake.resolve(); },
  };
}

const command = "printf 'after\\n' > page.txt; printf 'main {}\\n' > theme.css";

function makeSession(provider: Provider, baselineReady: () => boolean) {
  const repo = makeGitRepo({ name: `disk-${provider}`, remote: false, seedFile: 'page.txt', seedContent: 'before\n' });
  writeFileSync(join(repo.path, 'earlier.txt'), 'Already dirty before this turn.\n');
  const events: StudioEvent[] = [];
  const summaries: TurnSummary[] = [];
  const dispatched = deferred<void>();
  const nextDispatched = deferred<void>();
  const nextStarted = deferred<void>();
  const ended = deferred<void>();
  const filesReady = deferred<void>();
  let dispatches = 0;
  const dispatchBaselines: boolean[] = [];
  const dispatchPayloads: unknown[] = [];
  const onDispatch = (payload?: unknown) => {
    dispatches += 1;
    dispatchBaselines.push(baselineReady());
    dispatchPayloads.push(payload);
    dispatched.resolve();
    if (dispatches === 2) nextDispatched.resolve();
  };
  const options = {
    cwd: repo.path,
    onEvent: (event: StudioEvent) => {
      events.push(event);
      if (event.type === 'turn.started' && events.filter((row) => row.type === 'turn.started').length === 2) nextStarted.resolve();
      if (event.type === 'turn.ended') ended.resolve();
      if (event.type === 'turn.files' && event.observation.phase === 'ready') filesReady.resolve();
    },
    onState: () => {},
    onConnection: () => {},
    onTurnEnded: (summary: TurnSummary) => { summaries.push(summary); },
  };
  let session: AgentSession | AppServerSession;
  let startTool: () => Promise<void>;
  let endTool: (outcome: Outcome) => Promise<void>;
  let complete: (outcome: Outcome) => Promise<void>;
  let notify = async (_method: string, _params: unknown): Promise<void> => {};
  let exit = async (): Promise<void> => {};
  let stop = () => {};
  if (provider === 'claude') {
    const sdk = fakeSdk(onDispatch);
    session = new AgentSession({ ...options, sessionId: 'disk-session', query: sdk.queryFn });
    startTool = async () => {
      expect(await sdk.beforeTool()).not.toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
      await sdk.send({
        type: 'assistant', parent_tool_use_id: null,
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'shell-tool', name: 'Bash', input: { command } }] },
      });
    };
    endTool = (outcome) => sdk.send({
      type: 'user', parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'shell-tool', content: 'Fixture command ended.', is_error: outcome === 'failed' }] },
    });
    complete = (outcome) => sdk.send(outcome === 'completed'
      ? { type: 'result', subtype: 'success', duration_ms: 10 }
      : { type: 'result', subtype: 'error_during_execution', is_error: true, ...(outcome === 'interrupted' ? { terminal_reason: 'aborted_streaming' } : { errors: ['Fixture command failed.'] }) });
    stop = sdk.stop;
  } else {
    let handlers!: TransportHandlers;
    let activeTurnId = 'disk-turn';
    const responses: { id: string | number; result: unknown }[] = [];
    const errors: unknown[] = [];
    const frame = async (method: string, params: unknown) => {
      const value = { method, params };
      await handlers.onFrame?.(JSON.stringify(value), value, 'notification');
    };
    notify = frame;
    exit = async () => { await handlers.onExit?.(null, null); };
    const transport: SessionTransport = {
      request: async (method, params) => {
        if (method === 'thread/start') return { thread: { id: 'disk-thread' } };
        if (method === 'model/list') return { data: [] };
        if (method === 'turn/start') {
          onDispatch(params);
          activeTurnId = dispatches === 1 ? 'disk-turn' : `disk-turn-${dispatches}`;
          await frame('turn/started', { turn: { id: activeTurnId } });
          return { turn: { id: activeTurnId } };
        }
        return {};
      },
      notify: () => {},
      respond: (id, result) => { responses.push({ id, result }); },
      respondError: (...args) => { errors.push(args); },
      close: async () => {},
    };
    const codexRoot = makeDirWithFiles({ name: 'disk-codex', files: { codex: '#!/bin/sh\nexit 1\n', 'codex-code-mode-host': '#!/bin/sh\nexit 1\n' } });
    for (const name of ['codex', 'codex-code-mode-host']) chmodSync(join(codexRoot, name), 0o755);
    session = new AppServerSession({
      ...options,
      codexRoot,
      captureRoot: makeDirWithFiles({ name: 'disk-capture' }),
      connect: (given) => { handlers = given; return transport; },
    });
    startTool = async () => {
      await handlers.onServerRequest?.('item/commandExecution/requestApproval', 'approval', { itemId: 'shell-tool', command });
      const approval = events.findLast((event) => event.type === 'permission.requested');
      expect(approval?.type).toBe('permission.requested');
      if (approval?.type !== 'permission.requested') throw new Error('Missing command approval');
      expect(session.respond(approval.requestId, 'allow_once')).toBe(true);
      expect(responses.at(-1)).toEqual({ id: 'approval', result: { decision: 'accept' } });
      expect(errors).toEqual([]);
      await frame('item/started', { item: { id: 'shell-tool', type: 'commandExecution', command, status: 'inProgress' } });
    };
    endTool = (outcome) => frame('item/completed', { item: { id: 'shell-tool', type: 'commandExecution', command, status: outcome === 'failed' ? 'failed' : 'completed', exitCode: outcome === 'failed' ? 7 : 0 } });
    complete = (outcome) => frame('turn/completed', { turn: { id: activeTurnId, status: outcome, ...(outcome === 'failed' ? { error: { message: 'Fixture command failed.' } } : {}) } });
  }
  cleanups.push(async () => { await session.close(); stop(); });
  return { session, events, summaries, dispatched, nextDispatched, nextStarted, ended, filesReady, dispatchBaselines, dispatchPayloads, get dispatches() { return dispatches; }, cwd: repo.path, startTool, endTool, complete, notify, exit };
}

function writeFromShell(cwd: string, outcome: Outcome) {
  const result = spawnSync('/bin/sh', ['-c', `${command}; exit ${outcome === 'failed' ? 7 : 0}`], { cwd, encoding: 'utf8' });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(outcome === 'failed' ? 7 : 0);
  expect(readFileSync(join(cwd, 'page.txt'), 'utf8')).toBe('after\n');
  expect(readFileSync(join(cwd, 'theme.css'), 'utf8')).toBe('main {}\n');
}

for (const provider of ['claude', 'appserver'] as const) {
  describe(`${provider} turn disk observation`, () => {
    it('dispatches Send and allows the first tool or approval while the baseline is held', async () => {
      const snapshots = holdSnapshots();
      const harness = makeSession(provider, () => snapshots.baselineReady);
      harness.session.open();
      expect(harness.session.prompt('Update the fixture page and theme.')).toBe(true);
      await snapshots.preparing.promise;
      await harness.dispatched.promise;
      expect(harness.dispatches).toBe(1);
      expect(harness.dispatchBaselines).toEqual([false]);
      await harness.startTool();
      expect(snapshots.baselineReady).toBe(false);
      expect(harness.events.some((event) => event.type === 'tool.start')).toBe(true);
      writeFromShell(harness.cwd, 'completed');
      await harness.endTool('completed');
      await harness.complete('completed');
      expect(harness.session.isStreaming).toBe(false);
      expect(harness.session.isTurnLive).toBe(false);
      expect(harness.events.filter((event) => event.type === 'turn.files' && event.observation.phase === 'ready')).toEqual([]);
      expect(foldSessionState(harness.events).fileObservation).toEqual({ phase: 'preparing' });
      snapshots.prepared.resolve();
      await snapshots.finishing.promise;
      snapshots.finished.resolve();
      await harness.filesReady.promise;
      expect(foldSessionState(harness.events).touchedFiles).toEqual([]);
      expect(harness.events.filter((event) => event.type === 'tool.start')).toHaveLength(1);
      expect(harness.events.filter((event) => event.type === 'tool.end')).toEqual([expect.objectContaining({ status: 'completed' })]);
    });

    if (provider === 'appserver') it('does not hold a continuation behind the previous completion capture', async () => {
      const snapshots = holdSnapshots();
      const harness = makeSession(provider, () => snapshots.baselineReady);
      harness.session.open();
      harness.session.prompt('Update the fixture page and theme.');
      await snapshots.preparing.promise;
      snapshots.prepared.resolve();
      await snapshots.ready.promise;
      await harness.dispatched.promise;
      await harness.startTool();
      writeFromShell(harness.cwd, 'completed');
      await harness.endTool('completed');
      const completion = harness.complete('completed');
      await snapshots.finishing.promise;
      await harness.notify('turn/started', { turn: { id: 'next-provider-turn' } });
      expect(harness.events.filter((event) => event.type === 'turn.started')).toHaveLength(2);
      await harness.notify('item/started', { turnId: 'disk-turn', item: { id: 'stale-write', type: 'commandExecution' } });
      await harness.notify('turn/completed', { turn: { id: 'disk-turn', status: 'completed' } });
      expect(harness.events.filter((event) => event.type === 'turn.ended')).toHaveLength(1);
      snapshots.finished.resolve();
      await completion;
      await harness.notify('turn/completed', { turn: { id: 'next-provider-turn', status: 'completed' } });
      expect(harness.events.filter((event) => event.type === 'turn.started').map((event) => event.turnId)).toEqual(['t1', 't2']);
      expect(harness.events.filter((event) => event.type === 'turn.ended').map((event) => event.turnId)).toEqual(['t1', 't2']);
      await snapshots.completed.promise;
      expect(harness.events.filter((event) => event.type === 'turn.files' && event.turnId === 't1' && event.observation.phase === 'ready')).toEqual([]);
      expect(harness.events).toContainEqual(expect.objectContaining({ type: 'turn.files', turnId: 't1', observation: { phase: 'unavailable', reason: 'superseded' } }));
      expect(foldSessionState(harness.events).touchedFiles).toEqual([]);
    });

    if (provider === 'appserver') it('adds files from a command without approval once its baseline is ready', async () => {
      const snapshots = holdSnapshots();
      const harness = makeSession(provider, () => snapshots.baselineReady);
      harness.session.open();
      harness.session.prompt('Change a file.');
      await harness.dispatched.promise;
      snapshots.prepared.resolve();
      await snapshots.ready.promise;
      await harness.notify('item/started', { item: { id: 'command', type: 'commandExecution', command, status: 'inProgress' } });
      writeFromShell(harness.cwd, 'completed');
      await harness.notify('item/completed', { item: { id: 'command', type: 'commandExecution', command, status: 'completed', exitCode: 0 } });
      await harness.complete('completed');
      await snapshots.finishing.promise;
      expect(harness.session.isStreaming).toBe(false);
      snapshots.finished.resolve();
      await harness.filesReady.promise;
      expect(harness.events.some((event) => event.type === 'permission.requested')).toBe(false);
      expect(foldSessionState(harness.events).touchedFiles).toEqual([
        { path: 'page.txt', status: 'edited', hasSuccessfulChange: true, additions: 1, deletions: 1 },
        { path: 'theme.css', status: 'created', hasSuccessfulChange: true, additions: 1, deletions: 0 },
      ]);
    });

    if (provider === 'appserver') for (const itemType of ['commandExecution', 'collabAgentToolCall', 'imageGeneration', 'futureWriter']) it(`adds disk changes after a ${itemType} crashes without approval`, async () => {
      const snapshots = holdSnapshots();
      const harness = makeSession(provider, () => snapshots.baselineReady);
      harness.session.open();
      harness.session.prompt('Change a file.');
      await harness.dispatched.promise;
      snapshots.prepared.resolve();
      await snapshots.ready.promise;
      await harness.notify('item/started', { item: { id: 'writer', type: itemType, status: 'inProgress' } });
      writeFromShell(harness.cwd, 'completed');
      await harness.exit();
      await snapshots.finishing.promise;
      expect(harness.session.isStreaming).toBe(false);
      snapshots.finished.resolve();
      await harness.filesReady.promise;
      expect(foldSessionState(harness.events).touchedFiles.map((file) => file.path)).toEqual(['page.txt', 'theme.css']);
    });

    if (provider === 'appserver') it('adds disk changes from a completed writer without its start notification', async () => {
      const snapshots = holdSnapshots();
      const harness = makeSession(provider, () => snapshots.baselineReady);
      harness.session.open();
      harness.session.prompt('Change a file.');
      await harness.dispatched.promise;
      snapshots.prepared.resolve();
      await snapshots.ready.promise;
      writeFromShell(harness.cwd, 'completed');
      await harness.notify('item/completed', { item: { id: 'writer', type: 'fileChange', status: 'completed', changes: [] } });
      await harness.complete('completed');
      await snapshots.finishing.promise;
      snapshots.finished.resolve();
      await harness.filesReady.promise;
      expect(foldSessionState(harness.events).touchedFiles.map((file) => file.path)).toEqual(['page.txt', 'theme.css']);
    });

    for (const outcome of ['completed', 'failed', 'interrupted'] as const) {
      it(`ends a ${outcome} shell turn before its final capture settles`, async () => {
        const snapshots = holdSnapshots();
        const harness = makeSession(provider, () => snapshots.baselineReady);
        harness.session.open();
        expect(harness.session.prompt('Update the fixture page and theme.')).toBe(true);
        await snapshots.preparing.promise;
        await harness.dispatched.promise;
        expect(harness.dispatches).toBe(1);
        snapshots.prepared.resolve();
        await snapshots.ready.promise;
        expect(harness.dispatchBaselines).toEqual([false]);
        await harness.startTool();
        writeFromShell(harness.cwd, outcome);
        if (outcome === 'interrupted') await harness.session.interrupt();
        else await harness.endTool(outcome);
        await harness.complete(outcome);
        await snapshots.finishing.promise;
        expect(harness.events.filter((event) => event.type === 'turn.ended')).toHaveLength(1);
        expect(harness.summaries).toHaveLength(1);
        expect(harness.events.filter((event) => event.type === 'turn.ended')).toEqual([expect.objectContaining({ filesChanged: 0 })]);
        expect(harness.summaries[0]?.filesChanged).toBe(0);
        expect(harness.session.isStreaming).toBe(false);
        expect(harness.session.isTurnLive).toBe(false);
        expect(harness.events.filter((event) => event.type === 'turn.files' && event.observation.phase === 'ready')).toEqual([]);
        expect(foldSessionState(harness.events).fileObservation).toEqual({ phase: 'preparing' });
        snapshots.finished.resolve();
        await harness.filesReady.promise;
        expect(harness.events.filter((event) => event.type === 'turn.files' && event.observation.phase === 'ready')).toEqual([
          expect.objectContaining({ observation: { phase: 'ready', files: [
            { path: 'page.txt', operation: 'edit', additions: 1, deletions: 1 },
            { path: 'theme.css', operation: 'create', additions: 1, deletions: 0 },
          ] } }),
        ]);
        expect(foldSessionState(harness.events).touchedFiles).toEqual([
          { path: 'page.txt', status: 'edited', hasSuccessfulChange: true, additions: 1, deletions: 1 },
          { path: 'theme.css', status: 'created', hasSuccessfulChange: true, additions: 1, deletions: 0 },
        ]);
        expect(harness.events.some((event) => event.type === 'tool.start')).toBe(true);
        expect(harness.summaries[0]?.filesChanged).toBe(0);
      });
    }

    it('dispatches a queued prompt while the prior capture is held without inheriting its files', async () => {
      const snapshots = holdSnapshots();
      const harness = makeSession(provider, () => snapshots.baselineReady);
      harness.session.open();
      expect(harness.session.prompt('Update the fixture page and theme.')).toBe(true);
      await harness.dispatched.promise;
      snapshots.prepared.resolve();
      await snapshots.ready.promise;
      await harness.startTool();
      writeFromShell(harness.cwd, 'completed');
      await harness.endTool('completed');
      await harness.complete('completed');
      await snapshots.finishing.promise;
      expect(harness.session.prompt('Review the project without changing files.')).toBe(true);
      await harness.nextDispatched.promise;
      await harness.nextStarted.promise;
      expect(harness.dispatches).toBe(2);
      expect(foldSessionState(harness.events).touchedFiles).toEqual([]);
      snapshots.finished.resolve();
      await snapshots.completed.promise;
      await snapshots.nextReady.promise;
      expect(harness.events.filter((event) => event.type === 'turn.files' && event.turnId === 't1' && event.observation.phase === 'ready')).toEqual([]);
      expect(harness.events).toContainEqual(expect.objectContaining({ type: 'turn.files', turnId: 't1', observation: { phase: 'unavailable', reason: 'superseded' } }));
      await harness.complete('completed');
      await harness.filesReady.promise;
      expect(foldSessionState(harness.events).touchedFiles).toEqual([]);
      expect(harness.events.filter((event) => event.type === 'turn.files' && event.observation.phase === 'ready')).toEqual([
        expect.objectContaining({ turnId: 't2', observation: { phase: 'ready', files: [] } }),
      ]);
      expect(harness.events.filter((event) => event.type === 'turn.ended').map((event) => event.turnId)).toEqual(['t1', 't2']);
    });

    it('ignores a final snapshot that resolves after the session closes', async () => {
      const snapshots = holdSnapshots();
      const harness = makeSession(provider, () => snapshots.baselineReady);
      harness.session.open();
      expect(harness.session.prompt('Update the fixture page and theme.')).toBe(true);
      await snapshots.preparing.promise;
      snapshots.prepared.resolve();
      await snapshots.ready.promise;
      await harness.dispatched.promise;
      await harness.startTool();
      writeFromShell(harness.cwd, 'completed');
      await harness.endTool('completed');
      await harness.complete('completed');
      await snapshots.finishing.promise;
      await harness.session.close();
      const eventsAtClose = [...harness.events];
      const summariesAtClose = [...harness.summaries];
      snapshots.finished.resolve();
      await snapshots.completed.promise;
      expect(harness.events).toEqual(eventsAtClose);
      expect(harness.summaries).toEqual(summariesAtClose);
      expect(foldSessionState(harness.events).touchedFiles).toEqual([]);
      expect(harness.events.some((event) => event.type === 'turn.ended')).toBe(true);
    });
  });
}
