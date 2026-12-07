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
  const prepare = TurnFileChanges.prototype.prepare;
  const finish = TurnFileChanges.prototype.finish;
  jest.spyOn(TurnFileChanges.prototype, 'prepare').mockImplementation(async function (this: TurnFileChanges, turnId) {
    preparing.resolve();
    await prepared.promise;
    await prepare.call(this, turnId);
    baselineReady = true;
  });
  jest.spyOn(TurnFileChanges.prototype, 'finish').mockImplementation(async function (this: TurnFileChanges, turnId) {
    const changes = await finish.call(this, turnId);
    finishing.resolve();
    await finished.promise;
    return changes;
  });
  cleanups.push(() => { prepared.resolve(); finished.resolve(); });
  return { preparing, prepared, finishing, finished, get baselineReady() { return baselineReady; } };
}

function fakeSdk(onDispatch: (message: SDKUserMessage) => void) {
  const pending: { message: unknown; handled: ReturnType<typeof deferred<void>> }[] = [];
  let wake = deferred<void>();
  let stopped = false;
  const queryFn = ((args: { prompt: AsyncIterable<SDKUserMessage> }) => {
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
  const ended = deferred<void>();
  let dispatches = 0;
  const dispatchBaselines: boolean[] = [];
  const dispatchPayloads: unknown[] = [];
  const onDispatch = (payload?: unknown) => { dispatches += 1; dispatchBaselines.push(baselineReady()); dispatchPayloads.push(payload); dispatched.resolve(); };
  const options = {
    cwd: repo.path,
    onEvent: (event: StudioEvent) => { events.push(event); if (event.type === 'turn.ended') ended.resolve(); },
    onState: () => {},
    onConnection: () => {},
    onTurnEnded: (summary: TurnSummary) => { summaries.push(summary); },
  };
  let session: AgentSession | AppServerSession;
  let startTool: () => Promise<void>;
  let endTool: (outcome: Outcome) => Promise<void>;
  let complete: (outcome: Outcome) => Promise<void>;
  let notify = async (_method: string, _params: unknown): Promise<void> => {};
  let stop = () => {};
  if (provider === 'claude') {
    const sdk = fakeSdk(onDispatch);
    session = new AgentSession({ ...options, sessionId: 'disk-session', query: sdk.queryFn });
    startTool = () => sdk.send({
      type: 'assistant', parent_tool_use_id: null,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'shell-tool', name: 'Bash', input: { command } }] },
    });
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
    const frame = async (method: string, params: unknown) => {
      const value = { method, params };
      await handlers.onFrame?.(JSON.stringify(value), value, 'notification');
    };
    notify = frame;
    const transport: SessionTransport = {
      request: async (method, params) => {
        if (method === 'thread/start') return { thread: { id: 'disk-thread' } };
        if (method === 'model/list') return { data: [] };
        if (method === 'turn/start') {
          onDispatch(params);
          await frame('turn/started', { turn: { id: 'disk-turn' } });
          return { turn: { id: 'disk-turn' } };
        }
        return {};
      },
      notify: () => {}, respond: () => {}, respondError: () => {}, close: async () => {},
    };
    const codexRoot = makeDirWithFiles({ name: 'disk-codex', files: { codex: '#!/bin/sh\nexit 1\n', 'codex-code-mode-host': '#!/bin/sh\nexit 1\n' } });
    for (const name of ['codex', 'codex-code-mode-host']) chmodSync(join(codexRoot, name), 0o755);
    session = new AppServerSession({
      ...options,
      codexRoot,
      captureRoot: makeDirWithFiles({ name: 'disk-capture' }),
      connect: (given) => { handlers = given; return transport; },
    });
    startTool = () => frame('item/started', { item: { id: 'shell-tool', type: 'commandExecution', command, status: 'inProgress' } });
    endTool = (outcome) => frame('item/completed', { item: { id: 'shell-tool', type: 'commandExecution', command, status: outcome === 'failed' ? 'failed' : 'completed', exitCode: outcome === 'failed' ? 7 : 0 } });
    complete = (outcome) => frame('turn/completed', { turn: { id: 'disk-turn', status: outcome, ...(outcome === 'failed' ? { error: { message: 'Fixture command failed.' } } : {}) } });
  }
  cleanups.push(async () => { await session.close(); stop(); });
  return { session, events, summaries, dispatched, ended, dispatchBaselines, dispatchPayloads, get dispatches() { return dispatches; }, cwd: repo.path, startTool, endTool, complete, notify };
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
    it('cancels before dispatch while the baseline is pending and accepts a replacement prompt', async () => {
      const snapshots = holdSnapshots();
      const harness = makeSession(provider, () => snapshots.baselineReady);
      harness.session.open();
      expect(harness.session.prompt('Cancel this prompt.')).toBe(true);
      await snapshots.preparing.promise;
      await harness.session.interrupt();
      snapshots.prepared.resolve();
      await harness.ended.promise;
      expect(harness.dispatches).toBe(0);
      if (provider === 'appserver') expect(harness.events).toContainEqual(expect.objectContaining({ type: 'message.delivery', outcome: 'discarded' }));
      expect(harness.session.prompt('Replace the canceled prompt.')).toBe(true);
      await harness.dispatched.promise;
      expect(harness.dispatches).toBe(1);
      expect(JSON.stringify(harness.dispatchPayloads[0])).toContain('Replace the canceled prompt.');
    });

    if (provider === 'appserver') it('keeps wire-ordered continuation turns separate while the previous snapshot finishes', async () => {
      const snapshots = holdSnapshots();
      const harness = makeSession(provider, () => snapshots.baselineReady);
      harness.session.open();
      harness.session.prompt('Update the fixture page and theme.');
      await snapshots.preparing.promise;
      snapshots.prepared.resolve();
      await harness.dispatched.promise;
      await harness.startTool();
      writeFromShell(harness.cwd, 'completed');
      await harness.endTool('completed');
      const completion = harness.complete('completed');
      await snapshots.finishing.promise;
      const continuation = harness.notify('turn/started', { turn: { id: 'next-provider-turn' } });
      expect(harness.events.filter((event) => event.type === 'turn.started')).toHaveLength(1);
      snapshots.finished.resolve();
      await Promise.all([completion, continuation]);
      writeFileSync(join(harness.cwd, 'next.txt'), 'next turn\n');
      await harness.notify('turn/completed', { turn: { id: 'next-provider-turn', status: 'completed' } });
      expect(harness.events.filter((event) => event.type === 'turn.started').map((event) => event.turnId)).toEqual(['t1', 't2']);
      expect(harness.events.filter((event) => event.type === 'turn.ended').map((event) => [event.turnId, event.filesChanged])).toEqual([['t1', 2], ['t2', 1]]);
      expect(harness.summaries.map((summary) => summary.filesChanged)).toEqual([2, 1]);
      expect(foldSessionState(harness.events).touchedFiles.map((file) => file.path)).toEqual(['next.txt']);
    });

    for (const outcome of ['completed', 'failed', 'interrupted'] as const) {
      it(`awaits the baseline and final snapshot for a ${outcome} shell turn`, async () => {
        const snapshots = holdSnapshots();
        const harness = makeSession(provider, () => snapshots.baselineReady);
        harness.session.open();
        expect(harness.session.prompt('Update the fixture page and theme.')).toBe(true);
        await snapshots.preparing.promise;
        expect(harness.dispatches).toBe(0);
        snapshots.prepared.resolve();
        await harness.dispatched.promise;
        expect(harness.dispatchBaselines).toEqual([true]);
        await harness.startTool();
        writeFromShell(harness.cwd, outcome);
        if (outcome === 'interrupted') await harness.session.interrupt();
        else await harness.endTool(outcome);
        const completing = harness.complete(outcome);
        await snapshots.finishing.promise;
        expect(harness.events.filter((event) => event.type === 'turn.ended')).toEqual([]);
        expect(harness.summaries).toEqual([]);
        snapshots.finished.resolve();
        await completing;
        expect(harness.events.filter((event) => event.type === 'turn.ended')).toEqual([
          expect.objectContaining({ filesChanged: 2, fileChanges: [
            { path: 'page.txt', operation: 'edit', additions: 1, deletions: 1 },
            { path: 'theme.css', operation: 'create', additions: 1, deletions: 0 },
          ] }),
        ]);
        expect(harness.summaries).toEqual([expect.objectContaining({ filesChanged: 2 })]);
        expect(foldSessionState(harness.events).touchedFiles).toEqual([
          { path: 'page.txt', status: 'edited', hasSuccessfulChange: true, additions: 1, deletions: 1 },
          { path: 'theme.css', status: 'created', hasSuccessfulChange: true, additions: 1, deletions: 0 },
        ]);
        expect(harness.events.some((event) => event.type === 'tool.start')).toBe(true);
      });
    }

    it('ignores a final snapshot that resolves after the session closes', async () => {
      const snapshots = holdSnapshots();
      const harness = makeSession(provider, () => snapshots.baselineReady);
      harness.session.open();
      expect(harness.session.prompt('Update the fixture page and theme.')).toBe(true);
      await snapshots.preparing.promise;
      snapshots.prepared.resolve();
      await harness.dispatched.promise;
      await harness.startTool();
      writeFromShell(harness.cwd, 'completed');
      await harness.endTool('completed');
      const completing = harness.complete('completed');
      await snapshots.finishing.promise;
      await harness.session.close();
      const eventsAtClose = [...harness.events];
      const summariesAtClose = [...harness.summaries];
      snapshots.finished.resolve();
      await completing;
      expect(harness.events).toEqual(eventsAtClose);
      expect(harness.summaries).toEqual(summariesAtClose);
      expect(harness.events.some((event) => event.type === 'turn.ended')).toBe(false);
    });
  });
}
