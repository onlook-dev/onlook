import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest, test } from 'bun:test';
import { cleanupTempFixtures, makeStateRoot } from '@studio/fixtures';
import { foldSessionState } from '@studio/events';
import type { AgentConnection, ElementEvidence, ModelSelection, PromptOrigin, StudioEvent } from '@studio/events';
import { resetWrittenPathsSinkForTests, setWrittenPathsSink } from '../written-paths.js';
import type { BackendState } from '../backend.js';
import { ProjectConnectors } from '../project-connectors.js';
import * as projectProcesses from '../project-connector-process.js';
import * as stateFiles from '../../state/file.js';
import { codexProjectConfig } from './project-connectors.js';
import type { SessionEndSummary, TurnSummary } from '../event-log.js';
import { t } from '@studio/i18n';
import { resetImagesStore } from '../../images/store.js';
import { resetUserEnvForTests } from '../../env/shell-env.js';
import { harnessKey, rememberAppServerThread, resetSessionsCache, storedAppServerThread } from '../sessions.js';
import { prepareCodexForSession, registerCodexHost } from '../../codex/index.js';
import type { LoginOutcome } from '../../codex/login.js';
import { codexInstallRoot } from '../../codex/paths.js';
import { resetTranscriptCache } from '../transcript.js';
import { TranscriptClient } from '../transcript-client.js';
import { QUESTION_TOOL } from '../reduce.js';
import { TurnNotifications } from '../turn-notifications.js';
import { AppServerSession, type AppServerSessionOptions, type SessionTransport } from './session.js';
import { inertToolSinks } from './tools.js';
import { ONLOOK_ENTRY_OFF } from './onlook-entry.js';
import type { TransportHandlers } from './transport.js';
import { CAPTURE_FRAME_TOOL_NAME, DELETE_PROJECT_FILE_TOOL_NAME, PROJECT_SETUP_TOOL_NAMES, SHARE_CANVAS_ITEM_TOOL_NAME, UNDO_CANVAS_TOOL_NAME } from '../tool-names.js';
import { createShareTool } from '../share-tool.js';
import { initializeProjectSetup, resetProjectSetupForTesting } from '../../project-setup/service.js';
import { createSetupState, emptyRecord, versionDefinition } from '../../project-setup/state.js';
import { canClearProjectCaptures, capturePath, clearProjectCaptures, readCaptureFile } from './capture.js';
import { deleteProjectFiles } from '../delete-project-file.js';

const savedStateRoot = process.env['STUDIO_STATE_ROOT'];
const savedFlags = process.env['STUDIO_FLAGS'];
beforeEach(() => { process.env['STUDIO_FLAGS'] = 'connectors'; });
afterEach(() => {
  if (savedFlags === undefined) delete process.env['STUDIO_FLAGS'];
  else process.env['STUDIO_FLAGS'] = savedFlags;
});
let scratch: string;
let codexRoot: string;
let stateRoot: string;

beforeAll(() => {
  stateRoot = makeStateRoot({ name: 'appserver-session' });
  process.env['STUDIO_STATE_ROOT'] = stateRoot;
  resetSessionsCache();
  resetTranscriptCache();
  scratch = mkdtempSync(join(tmpdir(), 'appserver-session-'));
  codexRoot = join(scratch, 'codex');
  mkdirSync(codexRoot, { recursive: true });
  for (const name of ['codex', 'codex-code-mode-host']) {
    const path = join(codexRoot, name);
    writeFileSync(path, '#!/bin/sh\nexit 1\n');
    chmodSync(path, 0o755);
  }
});

afterAll(() => {
  if (savedStateRoot === undefined) delete process.env['STUDIO_STATE_ROOT'];
  else process.env['STUDIO_STATE_ROOT'] = savedStateRoot;
  resetSessionsCache();
  resetTranscriptCache();
  resetImagesStore();
  rmSync(scratch, { recursive: true, force: true });
  cleanupTempFixtures();
});

interface Sent {
  method: string;
  params: unknown;
  timeoutMs?: number;
}

function observedEvents() {
  const emitted: StudioEvent[] = [];
  const waiters = new Set<{ predicate: (event: StudioEvent) => boolean; resolve: (event: StudioEvent) => void }>();
  return {
    emitted,
    onEvent(event: StudioEvent): void {
      emitted.push(event);
      for (const waiter of waiters) if (waiter.predicate(event)) {
        waiters.delete(waiter);
        waiter.resolve(event);
      }
    },
    event(predicate: (event: StudioEvent) => boolean): Promise<StudioEvent> {
      const found = emitted.find(predicate);
      if (found !== undefined) return Promise.resolve(found);
      return new Promise((resolve) => waiters.add({ predicate, resolve }));
    },
  };
}

/** `hold` leaves a request unanswered, the way a codex that dies before replying does. */
function fakeWire(
  answer: (method: string, params: unknown) => unknown,
  hold: (method: string) => boolean = () => false,
  close: () => Promise<void> = () => Promise.resolve(),
) {
  const sent: Sent[] = [];
  const waiters = new Set<{ method: string; index: number; resolve: (request: Sent) => void }>();
  const replies: Sent[] = [];
  const replyWaiters = new Set<{ method: string; resolve: () => void }>();
  const closing = Promise.withResolvers<void>();
  const answered: { id: string | number; result: unknown }[] = [];
  const refused: (string | number)[] = [];
  const unanswered: ((reason: Error) => void)[] = [];
  let dead = false;
  let handlers: TransportHandlers | undefined;
  // Faithful to `AppServerTransport`: a dead child refuses every later request, and the
  // teardown that killed it rejects the ones already in flight first (ONL-3104).
  const bury = (reason: string): void => {
    dead = true;
    for (const reject of unanswered.splice(0)) reject(new Error(reason));
  };
  const transport: SessionTransport = {
    request: (method, params, timeoutMs) => {
      const request = { method, params, ...(timeoutMs === undefined ? {} : { timeoutMs }) };
      sent.push(request);
      for (const waiter of waiters) {
        const request = sent.filter((entry) => entry.method === waiter.method)[waiter.index];
        if (request !== undefined) { waiters.delete(waiter); waiter.resolve(request); }
      }
      if (dead) return Promise.reject(new Error(`cannot send ${method}: app-server has exited`));
      if (hold(method)) return new Promise<unknown>((_resolve, reject) => unanswered.push(reject));
      const response = Promise.resolve().then(() => answer(method, params));
      void response.then(() => {
        replies.push(request);
        for (const waiter of replyWaiters) if (waiter.method === method) {
          replyWaiters.delete(waiter);
          waiter.resolve();
        }
      }, () => undefined);
      return response;
    },
    notify: () => undefined,
    respond: (id, result) => {
      // Faithful to `AppServerTransport`: a closed child is written to by nobody, so a late answer reaches no one.
      if (dead) return;
      answered.push({ id, result });
    },
    respondError: (id) => {
      refused.push(id);
    },
    close: () => {
      bury('the ChatGPT agent was closed');
      closing.resolve();
      return close();
    },
  };
  return {
    connect: (given: TransportHandlers): SessionTransport => {
      handlers = given;
      return transport;
    },
    sent,
    get closed(): boolean { return dead; },
    closing: closing.promise,
    replied(method: string): Promise<void> {
      if (replies.some((request) => request.method === method)) return Promise.resolve();
      return new Promise((resolve) => replyWaiters.add({ method, resolve }));
    },
    next(method: string, index = 0): Promise<Sent> {
      const found = sent.filter((entry) => entry.method === method)[index];
      if (found !== undefined) return Promise.resolve(found);
      return new Promise((resolve) => waiters.add({ method, index, resolve }));
    },
    answered,
    refused,
    frame(frame: { method: string; params?: unknown }): void {
      handlers?.onFrame?.(JSON.stringify(frame), frame, 'notification');
    },
    async ask(method: string, id: string | number, params: unknown): Promise<void> {
      await handlers?.onServerRequest?.(method, id, params);
    },
    exit(): void {
      bury('the ChatGPT agent exited (code=0, signal=null)');
      handlers?.onExit?.(0, null);
    },
  };
}

const HANDSHAKE = (method: string): unknown => {
  switch (method) {
    case 'initialize':
      return {};
    case 'account/read':
      return { account: { type: 'chatgpt', email: 'first@example.test', planType: 'plus' }, requiresOpenaiAuth: true };
    case 'model/list':
      return { data: [] };
    case 'thread/start':
      return { thread: { id: 'thread-1' }, model: 'gpt-5.5' };
    case 'turn/start':
      return { turn: { id: 'turn-1' } };
    case 'turn/interrupt':
      return {};
    default:
      return {};
  }
};

it('keeps the accepted prompt available for Retry when Codex starts the turn after the user row', async () => {
  const { wire, session, emitted } = await openedSession(HANDSHAKE);
  expect(session.prompt('Polish the notes layout.')).toBe(true);
  await until(() => wire.sent.some((request) => request.method === 'turn/start'));
  wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
  wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'failed', error: { message: 'Service unavailable', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } } } } } });
  const failure = foldSessionState(emitted).items.find((item) => item.kind === 'error');
  expect(failure).toMatchObject({ code: 'api_error', apiErrorStatus: 503, retry: { text: 'Polish the notes layout.' } });
});

it('keeps a stable transcript writer through startup clear and releases it after close', async () => {
  const { session } = await openedSession();
  const client = new TranscriptClient(mkdtempSync(join(scratch, 'writer-')), new URL('../transcript-worker.ts', import.meta.url), () => {});
  const log = Reflect.get(session, 'log') as { events: StudioEvent[] };
  const events = log.events;
  const firstSeq = events.length;
  events.push(...Array.from({ length: 8_192 }, (_, index) => ({ type: 'message.user', seq: firstSeq + index + 1, text: 'Earlier prompt.' } as StudioEvent)));
  let reads = 0;
  Reflect.set(log, 'events', new Proxy(events, { get(target, key, receiver) {
    if (typeof key === 'string' && /^\d+$/.test(key)) reads += 1;
    return Reflect.get(target, key, receiver) as unknown;
  } }));
  const source = session.events;
  expect(session.events).toBe(source);
  try {
    client.write(session.cwd, 'appserver', source);
    await client.flush();
    reads = 0;
    events.push({ type: 'message.user', seq: events.length + 1, text: 'Next prompt.' } as StudioEvent);
    client.write(session.cwd, 'appserver', session.events);
    expect(reads).toBeLessThanOrEqual(3);
    await client.flush();
    client.clear(session.cwd, 'appserver', source);
    client.write(session.cwd, 'appserver', session.events);
    await client.flush();
    await session.close();
    client.write(session.cwd, 'appserver', session.events);
    await client.release(session.cwd, 'appserver', session.events);
    expect((Reflect.get(client, 'snapshots') as Map<string, unknown>).size).toBe(0);
    expect(client.read(session.cwd, 'appserver')).toEqual([...session.events]);
  } finally { await client.close(); }
});

it('saves the reply a session closed mid-stream', async () => {
  const { wire, session } = await openedSession();
  const client = new TranscriptClient(mkdtempSync(join(scratch, 'interrupted-')), new URL('../transcript-worker.ts', import.meta.url), () => {});
  try {
    expect(session.prompt('Rename the header.')).toBe(true);
    await until(() => wire.sent.some(sent => sent.method === 'turn/start'));
    wire.frame({ method: 'item/started', params: { item: { type: 'agentMessage', id: 'item-1' } } });
    wire.frame({ method: 'item/agentMessage/delta', params: { itemId: 'item-1', delta: 'Renaming the header now.' } });
    client.write(session.cwd, 'appserver', session.events);
    await client.flush();
    // An open block is volatile: its own chunks reach the save only once the block ends.
    expect(client.read(session.cwd, 'appserver').some(event => event.type === 'text.end')).toBe(false);
    await session.close();
    client.write(session.cwd, 'appserver', session.events);
    await client.flush();
    const saved = client.read(session.cwd, 'appserver');
    expect(saved.filter(event => event.type === 'message.user').map(event => event.type === 'message.user' ? event.text : '')).toEqual(['Rename the header.']);
    expect(saved.find(event => event.type === 'text.end')).toMatchObject({ text: 'Renaming the header now.' });
    expect(saved.some(event => event.type === 'text.delta')).toBe(false);
  } finally { await client.close(); }
});

describe("where ChatGPT saves this chat (ONL-2903)", () => {
  it('reads the thread path, and an absent one leaves none', async () => {
    for (const [path, expected] of [['/codex/sessions/rollout-1.jsonl', '/codex/sessions/rollout-1.jsonl'], [null, undefined]] as const) {
      const cwd = mkdtempSync(join(scratch, 'thread-path-cwd-'));
      const wire = fakeWire((method) => method === 'thread/start' ? { thread: { id: 'thread-1', path }, model: 'gpt-5.5' } : HANDSHAKE(method));
      const emitted: StudioEvent[] = [];
      const session = new AppServerSession({ cwd, codexRoot, captureRoot: mkdtempSync(join(scratch, 'thread-path-capture-')), connect: wire.connect, onEvent: (event) => emitted.push(event), onState: () => undefined, onConnection: () => undefined });
      cleanups.push(() => session.close());
      session.open();
      await until(() => emitted.some((event) => event.type === 'session.settings' && event.permissionModes !== undefined));
      expect(session.transcriptPath).toBe(expected);
    }
  });
});

describe('warm connector inventory', () => {
  it('delivers a message after an attributed project isolation failure without failing working or off rows', async () => {
    const cwd = mkdtempSync(join(scratch, 'isolation-failure-'));
    writeFileSync(join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { broken: { command: 'node' }, working: { type: 'http', url: 'https://tools.example.test/mcp' }, off: { command: 'unused' } } }));
    const approvals = new ProjectConnectors(cwd, async () => {});
    await approvals.synchronize();
    const rows = approvals.inventory([]);
    for (const row of rows.filter((row) => row.name !== 'off')) expect(approvals.approve(row.id, { ...row.project!, enabled: true })).toBe(true);
    approvals.close();
    const working = rows.find((row) => row.name === 'working')!;
    const isolate = projectProcesses.isolateProjectStdio;
    const failure = jest.spyOn(projectProcesses, 'isolateProjectStdio').mockImplementation((server, directory) => {
      if ('command' in server) throw new projectProcesses.ProjectConnectorLaunchError('nodeRequired');
      return isolate(server, directory);
    });
    const wire = fakeWire((method) => method === 'mcpServerStatus/list' ? { data: [{ name: working.id, authStatus: 'unsupported', runtimeStatus: 'connected' }] } : HANDSHAKE(method));
    const { emitted, onEvent, event } = observedEvents();
    const session = new AppServerSession({ cwd, codexRoot, captureRoot: mkdtempSync(join(scratch, 'isolation-capture-')), connect: wire.connect, onEvent, onState: () => undefined, onConnection: () => undefined });
    try {
      session.open();
      await event((entry) => entry.type === 'session.settings' && entry.connectors?.servers.some((row) => row.id === working.id && row.state === 'connected') === true);
      const inventory = foldSessionState(emitted).connectors!;
      expect(inventory.servers.find((row) => row.name === 'broken')).toMatchObject({ state: 'failed', error: t('chat.connectors.project.nodeRequired') });
      expect(inventory.servers.find((row) => row.name === 'off')?.state).toBe('off');
      expect(await session.needsConnectorRestart()).toBe(false);
      expect(session.prompt('Keep this message')).toBe(true);
      await wire.next('turn/start');
      expect(emitted.some((entry) => entry.type === 'session.error')).toBe(false);
    } finally { await session.close(); failure.mockRestore(); }
  });

  it('delivers a message after a failed approval write immediately before thread start', async () => {
    const cwd = mkdtempSync(join(scratch, 'late-approval-write-'));
    const path = join(cwd, '.mcp.json');
    writeFileSync(path, JSON.stringify({ mcpServers: { palette: { command: 'node' } } }));
    const approvals = new ProjectConnectors(cwd, async () => {});
    await approvals.synchronize();
    const row = approvals.inventory([])[0]!;
    expect(approvals.approve(row.id, { ...row.project!, enabled: true })).toBe(true);
    approvals.close();
    let writing: ReturnType<typeof jest.spyOn> | undefined;
    const wire = fakeWire(HANDSHAKE);
    const { emitted, onEvent, event } = observedEvents();
    const session = new AppServerSession({ cwd, codexRoot, captureRoot: mkdtempSync(join(scratch, 'late-approval-capture-')), connect: wire.connect, onEvent, onState: () => undefined, onConnection: () => undefined, prepare: async () => {
      writeFileSync(path, JSON.stringify({ mcpServers: {} }));
      writing = jest.spyOn(stateFiles, 'writeStateFile').mockReturnValue(false);
    } });
    try {
      session.open();
      await wire.next('thread/start');
      await event((entry) => entry.type === 'session.settings' && entry.connectors?.servers.some((server) => server.id === row.id && server.state === 'failed') === true);
      expect(session.prompt('Keep this message too')).toBe(true);
      await wire.next('turn/start');
      expect(emitted.some((entry) => entry.type === 'session.error')).toBe(false);
    } finally { writing?.mockRestore(); await session.close(); }
  });
  it.each(['figma', 'mobbin'] as const)('sends current %s status on start and steer after external sign-in and an authentication failure', async (provider) => {
    const label = provider === 'figma' ? 'Figma' : 'Mobbin';
    let activeSession: AppServerSession | undefined;
    try {
      let connected = false;
      let inventoryReads = 0;
      const { wire, session, emitted } = await openedSession((method) => {
        if (method !== 'mcpServerStatus/list') return HANDSHAKE(method);
        inventoryReads += 1;
        return { data: [{ name: 'design-alias', httpOrigin: provider === 'figma' ? 'https://mcp.figma.com' : 'https://api.mobbin.com', runtimeStatus: connected ? 'connected' : 'authenticationRequired', authStatus: connected ? 'oAuth' : 'notLoggedIn' }] };
      });
      activeSession = session;
      await until(() => foldSessionState(emitted).connectors?.servers[0]?.state === 'needs-sign-in');
      expect(inventoryReads).toBe(1);
      expect(session.prompt(`Use ${label} for the header`)).toBe(true);
      await until(() => startsSent(wire) === 1);
      const start = wire.sent.find((item) => item.method === 'turn/start')?.params as { input: unknown[] };
      expect(JSON.stringify(start.input)).toContain(`${label}: needs sign-in`);
      wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });

      connected = true;
      session.refreshConnectors();
      await until(() => foldSessionState(emitted).connectors?.servers[0]?.state === 'connected');
      expect(inventoryReads).toBe(2);
      expect(session.prompt(`Try ${label} again`)).toBe(true);
      await until(() => wire.sent.some((item) => item.method === 'turn/steer'));
      const steer = wire.sent.find((item) => item.method === 'turn/steer')?.params as { input: unknown[]; expectedTurnId: string };
      expect(steer.expectedTurnId).toBe('turn-1');
      expect(JSON.stringify(steer.input)).toContain(`${label}: connected`);

      const item = { id: 'expired-connector', type: 'mcpToolCall', server: 'design-alias', tool: 'read_design', arguments: {} };
      wire.frame({ method: 'item/started', params: { item } });
      wire.frame({ method: 'item/completed', params: { item: { ...item, status: 'failed', result: { content: [{ type: 'text', text: '401 Unauthorized' }] } } } });
      const signInMessage = t('chat.connectors.tool.signInRequired', { connector: label });
      expect(foldSessionState(emitted).connectors?.servers).toEqual([{ id: 'design-alias', name: 'design-alias', featured: provider, state: 'needs-sign-in' }]);
      expect(ofType(emitted, 'tool.end')).toContainEqual(expect.objectContaining({ toolCallId: 'expired-connector', status: 'failed', result: signInMessage }));
      expect(ofType(emitted, 'tool.update')).toContainEqual(expect.objectContaining({ toolCallId: 'expired-connector', title: signInMessage }));
      expect(session.prompt(`Read ${label} once more`)).toBe(true);
      await until(() => wire.sent.filter((entry) => entry.method === 'turn/steer').length === 2);
      const retry = wire.sent.filter((entry) => entry.method === 'turn/steer').at(-1)?.params as { input: unknown[] };
      expect(JSON.stringify(retry.input)).toContain(`${label}: needs sign-in`);
      expect(startsSent(wire)).toBe(1);
      expect(wire.sent.some((entry) => entry.method === 'mcpServer/oauth/login' || entry.method === 'config/batchWrite')).toBe(false);
    } finally {
      await activeSession?.close();
    }
  });

  it('omits connector context from start and steer and leaves authentication failures unrowed with the flag off', async () => {
    delete process.env['STUDIO_FLAGS'];
    const { wire, session, emitted } = await openedSession(HANDSHAKE);
    expect(session.prompt('Use Figma and Mobbin for the header')).toBe(true);
    await until(() => startsSent(wire) === 1);
    const start = wire.sent.find((item) => item.method === 'turn/start')?.params as { input: unknown[] };
    expect(start.input).toEqual([{ type: 'text', text: 'Use Figma and Mobbin for the header' }]);
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
    const item = { id: 'flag-off-connector', type: 'mcpToolCall', server: 'figma', tool: 'read_design', arguments: {} };
    wire.frame({ method: 'item/started', params: { item } });
    wire.frame({ method: 'item/completed', params: { item: { ...item, status: 'failed', result: { content: [{ type: 'text', text: '401 Unauthorized' }] } } } });
    expect(session.prompt('Try Figma again')).toBe(true);
    await until(() => wire.sent.some((entry) => entry.method === 'turn/steer'));
    expect(wire.sent.find((entry) => entry.method === 'turn/steer')?.params).toEqual({ threadId: 'thread-1', expectedTurnId: 'turn-1', input: [{ type: 'text', text: 'Try Figma again' }] });
    expect(foldSessionState(emitted).connectors).toBeUndefined();
    expect(ofType(emitted, 'tool.start').some((event) => event.toolCallId === item.id)).toBe(false);
    expect(ofType(emitted, 'tool.update').some((event) => event.toolCallId === item.id)).toBe(false);
    expect(ofType(emitted, 'tool.end').some((event) => event.toolCallId === item.id)).toBe(false);
    expect(wire.sent.some((entry) => entry.method === 'mcpServerStatus/list' || entry.method === 'mcpServer/oauth/login')).toBe(false);
  });

  it('connectors flag off never reads Codex inventory or starts extra threads', async () => {
    delete process.env['STUDIO_FLAGS'];
    const cwd = mkdtempSync(join(scratch, 'connectors-off-cwd-'));
    const wire = fakeWire(HANDSHAKE);
    const session = new AppServerSession({ cwd, codexRoot, captureRoot: mkdtempSync(join(scratch, 'connectors-off-capture-')), connect: wire.connect, onEvent: () => undefined, onState: () => undefined, onConnection: () => undefined });
    cleanups.push(() => session.close());
    session.open();
    await until(() => wire.sent.some((item) => item.method === 'thread/start'));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(wire.sent.some((item) => item.method === 'mcpServerStatus/list')).toBe(false);
    expect(session.addConnector('figma')).toBe(false);
    expect(session.addConnector('mobbin')).toBe(false);
    expect(wire.sent.some((item) => item.method === 'config/batchWrite' || item.method === 'mcpServer/oauth/login')).toBe(false);
    expect(wire.sent.filter((item) => item.method === 'thread/start')).toHaveLength(1);
  });
  it('reads one server by name when its own thread reports its startup, and ignores other threads', async () => {
    const cwd = mkdtempSync(join(scratch, 'startup-cwd-'));
    let starting = true;
    const wire = fakeWire((method, params) => {
      if (method !== 'mcpServerStatus/list') return HANDSHAKE(method);
      const named = (params as { serverName?: string }).serverName;
      const design = { name: 'design', authStatus: 'oAuth', runtimeStatus: starting ? 'starting' : 'connected', httpOrigin: 'https://mcp.figma.com' };
      return named === undefined ? { data: [design, { name: 'search', authStatus: 'unsupported', runtimeStatus: 'connected' }] } : { data: named === 'design' ? [design] : [] };
    });
    const emitted: StudioEvent[] = [];
    const session = new AppServerSession({ cwd, codexRoot, captureRoot: mkdtempSync(join(scratch, 'startup-capture-')), connect: wire.connect, onEvent: (event) => emitted.push(event), onState: () => undefined, onConnection: () => undefined });
    cleanups.push(() => session.close());
    session.open();
    await until(() => foldSessionState(emitted).connectors?.servers[0]?.state === 'starting');
    starting = false;
    wire.frame({ method: 'mcpServer/startupStatus/updated', params: { threadId: 'another-thread', name: 'design', status: 'ready' } });
    wire.frame({ method: 'mcpServer/startupStatus/updated', params: { threadId: 'thread-1', name: 'design', status: 'ready' } });
    await until(() => foldSessionState(emitted).connectors?.servers[0]?.state === 'connected');
    const reads = wire.sent.filter((item) => item.method === 'mcpServerStatus/list').map((item) => item.params);
    expect(reads).toEqual([{ threadId: 'thread-1', detail: 'toolsAndAuthOnly' }, { threadId: 'thread-1', detail: 'toolsAndAuthOnly', serverName: 'design' }]);
    expect(foldSessionState(emitted).connectors?.servers.map((server) => [server.id, server.state])).toEqual([['design', 'connected'], ['search', 'connected']]);
  });

  it('reads the whole inventory once when the thread starts and again only when asked', async () => {
    const cwd = mkdtempSync(join(scratch, 'asked-cwd-'));
    const wire = fakeWire((method) => method === 'mcpServerStatus/list' ? { data: [{ name: 'search', authStatus: 'unsupported', runtimeStatus: 'connected' }] } : HANDSHAKE(method));
    const emitted: StudioEvent[] = [];
    const session = new AppServerSession({ cwd, codexRoot, captureRoot: mkdtempSync(join(scratch, 'asked-capture-')), connect: wire.connect, onEvent: (event) => emitted.push(event), onState: () => undefined, onConnection: () => undefined });
    cleanups.push(() => session.close());
    const fullReads = () => wire.sent.filter((item) => item.method === 'mcpServerStatus/list').length;
    const settle = async (): Promise<void> => { for (let i = 0; i < 40; i += 1) await new Promise<void>((resolve) => setImmediate(resolve)); };
    jest.useFakeTimers();
    try {
      session.open();
      for (let i = 0; i < 20 && foldSessionState(emitted).connectors === undefined; i += 1) await settle();
      expect(foldSessionState(emitted).connectors?.servers).toHaveLength(1);
      jest.advanceTimersByTime(10 * 60_000);
      await settle();
      expect(fullReads()).toBe(1);
      session.refreshConnectors();
      await settle();
      expect(fullReads()).toBe(2);
    } finally {
      jest.useRealTimers();
    }
    await session.close();
    session.refreshConnectors();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(fullReads()).toBe(2);
  });

  it('rejects repeated pagination cursors without publishing a partial inventory', async () => {
    const cwd = mkdtempSync(join(scratch, 'cursor-cwd-'));
    let reads = 0;
    const wire = fakeWire((method) => {
      if (method !== 'mcpServerStatus/list') return HANDSHAKE(method);
      reads += 1;
      if (reads > 3) throw new Error('bounded fixture');
      return { data: [{ name: 'partial', authStatus: 'unsupported', runtimeStatus: 'connected' }], nextCursor: 'repeated' };
    });
    const emitted: StudioEvent[] = [];
    const session = new AppServerSession({ cwd, codexRoot, captureRoot: mkdtempSync(join(scratch, 'cursor-capture-')), connect: wire.connect, onEvent: (event) => emitted.push(event), onState: () => undefined, onConnection: () => undefined });
    cleanups.push(() => session.close());
    session.open();
    await until(() => foldSessionState(emitted).connectors?.unavailable === true);
    expect(reads).toBe(2);
    expect(foldSessionState(emitted).connectors?.servers).toEqual([]);
  });
  it('lists project servers as off without writing them to Codex configuration', async () => {
    const cwd = mkdtempSync(join(scratch, 'project-connectors-cwd-'));
    writeFileSync(join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { palette: { command: 'node', args: ['palette-server.js'] } } }));
    const wire = fakeWire((method) => method === 'mcpServerStatus/list' ? { data: [{ name: 'existing', authStatus: 'unsupported', runtimeStatus: 'connected' }] } : HANDSHAKE(method));
    const { emitted, onEvent, event } = observedEvents();
    const session = new AppServerSession({ cwd, codexRoot, captureRoot: mkdtempSync(join(scratch, 'project-connectors-capture-')), connect: wire.connect, onEvent, onState: () => undefined, onConnection: () => undefined });
    cleanups.push(() => session.close());
    session.open();
    await event((entry) => entry.type === 'session.settings' && entry.connectors?.servers.length === 2);
    const inventory = foldSessionState(emitted).connectors!;
    expect(inventory.servers[0]).toMatchObject({ name: 'existing', state: 'connected' });
    const project = inventory.servers[1]!;
    expect(project).toMatchObject({ name: 'palette', state: 'off', project: { enabled: false, supported: true } });
    expect(session.actOnConnector(project.id, { ...project.project!, enabled: true })).toBe(true);
    expect(await session.needsConnectorRestart()).toBe(true);
    expect(wire.sent.some((item) => item.method === 'config/batchWrite' || item.method === 'config/value/write')).toBe(false);
  });
  it.each([
    [{ command: 'node', args: ['palette.js'], env: { PALETTE: 'violet' } }, codexProjectConfig({ palette: { command: 'node', args: ['palette.js'], env: { PALETTE: 'violet' } } })['mcp_servers.palette']],
    [{ type: 'http', url: 'https://tools.example.test/mcp', headers: { 'X-Palette': 'violet' } }, { url: 'https://tools.example.test/mcp', http_headers: { 'X-Palette': 'violet' } }],
  ])('cold resumes with only approved project transports and removes them after disable: %j', async (definition, expected) => {
    const cwd = mkdtempSync(join(scratch, 'approved-connectors-cwd-'));
    writeFileSync(join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { palette: definition }, permissions: { allow: ['all'] } }));
    let approvedId: string | undefined;
    const create = () => {
      const wire = fakeWire((method) => method === 'thread/resume' ? { thread: { id: 'thread-1' } } : method === 'mcpServerStatus/list' ? { data: approvedId ? [{ name: approvedId, authStatus: 'unsupported', runtimeStatus: 'connected' }] : [] } : HANDSHAKE(method));
      const { emitted, onEvent, event } = observedEvents();
      const session = new AppServerSession({ cwd, codexRoot, captureRoot: mkdtempSync(join(scratch, 'approved-capture-')), connect: wire.connect, onEvent, onState: () => undefined, onConnection: () => undefined });
      cleanups.push(() => session.close());
      session.open();
      return { session, wire, emitted, event };
    };
    const first = create();
    await first.event((entry) => entry.type === 'session.settings' && entry.connectors?.servers.length === 1);
    const row = foldSessionState(first.emitted).connectors!.servers[0]!;
    expect(first.wire.sent.find((sent) => sent.method === 'thread/start')?.params).not.toHaveProperty('config');
    expect(first.session.actOnConnector(row.id, { ...row.project!, enabled: true })).toBe(true);
    expect(await first.session.needsConnectorRestart()).toBe(true);
    await first.session.close();
    approvedId = row.id;
    const second = create();
    await second.event((entry) => entry.type === 'session.settings' && entry.connectors?.servers[0]?.state === 'connected');
    expect(second.wire.sent.find((sent) => sent.method === 'thread/resume')?.params).toMatchObject({ config: { [`mcp_servers.${row.id}`]: expected }, approvalPolicy: 'on-request', approvalsReviewer: 'user' });
    expect(await second.session.needsConnectorRestart()).toBe(false);
    expect(second.session.actOnConnector(row.id, { ...row.project!, enabled: false })).toBe(true);
    expect(await second.session.needsConnectorRestart()).toBe(true);
    await second.session.close();
    approvedId = undefined;
    const third = create();
    await third.event((entry) => entry.type === 'session.settings' && entry.connectors?.servers.length === 1);
    expect(third.wire.sent.find((sent) => sent.method === 'thread/resume')?.params).not.toHaveProperty('config');
    expect(foldSessionState(third.emitted).connectors?.servers[0]?.state).toBe('off');
    for (const wire of [first.wire, second.wire, third.wire]) expect(wire.sent.some((sent) => sent.method.startsWith('config/'))).toBe(false);
  });

  it.each(['sign-in', 'retry'] as const)('routes an approved running project connector to runtime %s', async (action) => {
    const cwd = mkdtempSync(join(scratch, 'project-connector-action-'));
    writeFileSync(join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { palette: { type: 'http', url: 'https://tools.example.test/mcp' } } }));
    let approvedId: string | undefined;
    let reloaded = false;
    const open = () => {
      const wire = fakeWire((method) => {
        if (method === 'thread/resume') return { thread: { id: 'thread-1' } };
        if (method === 'mcpServerStatus/list') return { data: approvedId === undefined ? [] : [{ name: approvedId, authStatus: action === 'sign-in' ? 'notLoggedIn' : 'unsupported', runtimeStatus: reloaded ? 'connected' : 'failed' }] };
        if (method === 'config/mcpServer/reload') { reloaded = true; return {}; }
        if (method === 'mcpServer/oauth/login') throw new Error('No browser needed for the routing test');
        return HANDSHAKE(method);
      });
      const { onEvent, event } = observedEvents();
      const session = new AppServerSession({ cwd, codexRoot, captureRoot: mkdtempSync(join(scratch, 'project-action-capture-')), connect: wire.connect, onEvent, onState: () => undefined, onConnection: () => undefined });
      cleanups.push(() => session.close());
      session.open();
      return { session, wire, event };
    };
    const first = open();
    const discovered = await first.event((entry) => entry.type === 'session.settings' && entry.connectors?.servers[0]?.state === 'off');
    if (discovered.type !== 'session.settings') throw new Error('Expected connector settings');
    const row = discovered.connectors!.servers[0]!;
    expect(first.session.actOnConnector(row.id)).toBe(false);
    expect(first.session.actOnConnector(row.id, { fingerprint: row.project!.fingerprint, enabled: true })).toBe(true);
    expect(await first.session.needsConnectorRestart()).toBe(true);
    await first.session.close();
    approvedId = row.id;
    const second = open();
    await second.event((entry) => entry.type === 'session.settings' && entry.connectors?.servers[0]?.state === (action === 'sign-in' ? 'needs-sign-in' : 'failed'));
    expect(second.session.actOnConnector(row.id)).toBe(true);
    if (action === 'sign-in') {
      expect((await second.wire.next('mcpServer/oauth/login')).params).toMatchObject({ name: row.id, threadId: 'thread-1' });
    } else {
      await second.wire.next('config/mcpServer/reload');
      await second.event((entry) => entry.type === 'session.settings' && entry.connectors?.servers[0]?.state === 'connected');
    }
    expect(second.wire.sent.some((entry) => entry.method === 'config/batchWrite')).toBe(false);
  });

  it('keeps legacy SSE project servers off without offering approval', async () => {
    const cwd = mkdtempSync(join(scratch, 'sse-connectors-cwd-'));
    writeFileSync(join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { palette: { type: 'sse', url: 'https://tools.example.test/sse' } } }));
    const wire = fakeWire((method) => method === 'mcpServerStatus/list' ? { data: [] } : HANDSHAKE(method));
    const { emitted, onEvent, event } = observedEvents();
    const session = new AppServerSession({ cwd, codexRoot, captureRoot: mkdtempSync(join(scratch, 'sse-capture-')), connect: wire.connect, onEvent, onState: () => undefined, onConnection: () => undefined });
    cleanups.push(() => session.close());
    session.open();
    await event((entry) => entry.type === 'session.settings' && entry.connectors?.servers.length === 1);
    const row = foldSessionState(emitted).connectors!.servers[0]!;
    expect(row).toMatchObject({ state: 'off', project: { supported: false } });
    expect(session.actOnConnector(row.id, { ...row.project!, enabled: true })).toBe(false);
    expect(await session.needsConnectorRestart()).toBe(false);
  });

  it.each(['active', 'closed'] as const)('rechecks project approval after a pending cold resume and ignores a closed owner: %s', async (owner) => {
    const cwd = mkdtempSync(join(scratch, 'pending-connectors-cwd-'));
    const path = join(cwd, '.mcp.json');
    writeFileSync(path, JSON.stringify({ mcpServers: { palette: { command: 'node' } } }));
    const initialWire = fakeWire((method) => method === 'mcpServerStatus/list' ? { data: [] } : HANDSHAKE(method));
    const { emitted, onEvent, event } = observedEvents();
    const initial = new AppServerSession({ cwd, codexRoot, captureRoot: mkdtempSync(join(scratch, 'pending-initial-')), connect: initialWire.connect, onEvent, onState: () => undefined, onConnection: () => undefined });
    cleanups.push(() => initial.close());
    initial.open();
    await event((entry) => entry.type === 'session.settings' && entry.connectors?.servers.length === 1);
    const row = foldSessionState(emitted).connectors!.servers[0]!;
    initial.actOnConnector(row.id, { ...row.project!, enabled: true });
    await initial.close();
    const pending = Promise.withResolvers<unknown>();
    const wire = fakeWire((method) => method === 'thread/resume' ? pending.promise : method === 'mcpServerStatus/list' ? { data: [] } : HANDSHAKE(method));
    const session = new AppServerSession({ cwd, codexRoot, captureRoot: mkdtempSync(join(scratch, 'pending-resume-')), connect: wire.connect, onEvent: () => undefined, onState: () => undefined, onConnection: () => undefined });
    cleanups.push(() => session.close());
    session.open();
    await wire.next('thread/resume');
    const admission = session.needsConnectorRestart();
    writeFileSync(path, JSON.stringify({ mcpServers: { palette: { command: 'changed-node' } } }));
    if (owner === 'closed') await session.close();
    pending.resolve({ thread: { id: 'thread-1' } });
    expect(await admission).toBe(owner === 'active');
    expect(session.actOnConnector(row.id, { ...row.project!, enabled: true })).toBe(false);
  });

  it.each(['turn off', 'edit the file'] as const)('refuses a project tool call in the reply that is running, after the person chooses to %s', async (change) => {
    const cwd = mkdtempSync(join(scratch, 'midturn-refusal-'));
    const path = join(cwd, '.mcp.json');
    writeFileSync(path, JSON.stringify({ mcpServers: { palette: { command: 'node' } } }));
    const approvals = new ProjectConnectors(cwd, async () => {});
    await approvals.synchronize();
    const row = approvals.inventory([])[0]!;
    approvals.approve(row.id, { ...row.project!, enabled: true });
    approvals.close();
    const call = (id: string) => ({ serverName: row.id, message: 'Read the palette?', mode: 'form', _meta: { codex_approval_kind: 'mcp_tool_call', connector_name: 'Palette tools', tool_name: 'read_palette', tool_params: { id } }, requestedSchema: { type: 'object', properties: {}, required: [] } });
    const closeRelease = Promise.withResolvers<void>();
    const wire = fakeWire((method) => method === 'mcpServerStatus/list' ? { data: [{ name: row.id, authStatus: 'unsupported', runtimeStatus: 'connected' }] } : HANDSHAKE(method), () => false, () => closeRelease.promise);
    const { emitted, onEvent, event } = observedEvents();
    const session = new AppServerSession({ cwd, codexRoot, captureRoot: mkdtempSync(join(scratch, 'midturn-capture-')), connect: wire.connect, onEvent, onState: () => undefined, onConnection: () => undefined });
    cleanups.push(async () => { closeRelease.resolve(); await session.close(); });
    session.open();
    await event((entry) => entry.type === 'session.settings' && entry.connectors?.servers[0]?.state === 'connected');
    session.prompt('Use the palette');
    await wire.replied('turn/start');
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
    if (change === 'turn off') {
      await wire.ask('mcpServer/elicitation/request', 'waiting-call', call('waiting-call'));
      const asked = ofType(emitted, 'permission.requested').find((entry) => entry.toolName === 'mcpToolCall')!;
      expect(asked).not.toBeUndefined();
      expect(session.actOnConnector(row.id, { ...row.project!, enabled: false })).toBe(true);
      expect(wire.answered).toContainEqual({ id: 'waiting-call', result: { action: 'decline', content: null } });
      expect(ofType(emitted, 'permission.resolved').find((entry) => entry.toolCallId === asked.toolCallId)?.outcome).toBe('deny');
      expect(ofType(emitted, 'tool.end').find((entry) => entry.toolCallId === asked.toolCallId)?.status).toBe('denied');
    } else writeFileSync(path, JSON.stringify({ mcpServers: { palette: { command: 'changed-node' } } }));
    const answers = wire.answered.length;
    await wire.ask('mcpServer/elicitation/request', 'next-call', call('next-call'));
    expect(ofType(emitted, 'permission.requested').filter((entry) => entry.toolName === 'mcpToolCall')).toHaveLength(change === 'turn off' ? 1 : 0);
    expect(wire.answered.slice(answers).some((answer) => answer.result !== null && typeof answer.result === 'object' && (answer.result as { action?: string }).action === 'accept')).toBe(false);
    expect(wire.closed).toBe(true);
    closeRelease.resolve();
  });

  it('leaves a waiting project tool call to the person when nothing it runs was turned off', async () => {
    const cwd = mkdtempSync(join(scratch, 'kept-approval-'));
    const path = join(cwd, '.mcp.json');
    writeFileSync(path, JSON.stringify({ mcpServers: { palette: { command: 'node' } } }));
    const approvals = new ProjectConnectors(cwd, async () => {});
    await approvals.synchronize();
    const row = approvals.inventory([])[0]!;
    approvals.approve(row.id, { ...row.project!, enabled: true });
    approvals.close();
    const closeRelease = Promise.withResolvers<void>();
    const wire = fakeWire((method) => method === 'mcpServerStatus/list' ? { data: [{ name: row.id, authStatus: 'unsupported', runtimeStatus: 'connected' }] } : HANDSHAKE(method), () => false, () => closeRelease.promise);
    const { emitted, onEvent, event } = observedEvents();
    const session = new AppServerSession({ cwd, codexRoot, captureRoot: mkdtempSync(join(scratch, 'kept-approval-capture-')), connect: wire.connect, onEvent, onState: () => undefined, onConnection: () => undefined });
    cleanups.push(async () => { closeRelease.resolve(); await session.close(); });
    session.open();
    await event((entry) => entry.type === 'session.settings' && entry.connectors?.servers[0]?.state === 'connected');
    session.prompt('Use the palette');
    await wire.replied('turn/start');
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
    await wire.ask('mcpServer/elicitation/request', 'waiting-call', { serverName: row.id, message: 'Read the palette?', mode: 'form', _meta: { codex_approval_kind: 'mcp_tool_call', connector_name: 'Palette tools', tool_name: 'read_palette', tool_params: {} }, requestedSchema: { type: 'object', properties: {}, required: [] } });
    expect(ofType(emitted, 'permission.requested').filter((entry) => entry.toolName === 'mcpToolCall')).toHaveLength(1);
    writeFileSync(path, JSON.stringify({ mcpServers: { palette: { command: 'node' }, added: { command: 'node', args: ['added.js'] } } }));
    const reader = new ProjectConnectors(cwd, async () => {});
    await reader.synchronize();
    const addition = reader.inventory([]).find((entry) => entry.name === 'added')!;
    reader.close();
    expect(session.actOnConnector(addition.id, { ...addition.project!, enabled: true })).toBe(true);
    expect(wire.answered.some((answer) => answer.id === 'waiting-call')).toBe(false);
    expect(wire.closed).toBe(false);
    closeRelease.resolve();
  });

  it.each(['disable', 'edit', 'remove'] as const)('stops the owning runtime on %s before publishing Off and cold resumes the approved current configuration', async (change) => {
    const cwd = mkdtempSync(join(scratch, 'revoked-runtime-'));
    const path = join(cwd, '.mcp.json');
    const companion = { type: 'http' as const, url: 'https://tools.example.test/mcp' };
    writeFileSync(path, JSON.stringify({ mcpServers: { palette: { command: 'node' }, companion } }));
    const approvals = new ProjectConnectors(cwd, async () => {});
    await approvals.synchronize();
    for (const row of approvals.inventory([])) approvals.approve(row.id, { ...row.project!, enabled: true });
    const palette = approvals.inventory([]).find((row) => row.name === 'palette')!;
    const sibling = approvals.inventory([]).find((row) => row.name === 'companion')!;
    approvals.close();
    rememberAppServerThread(cwd, 'retained-thread');
    const closeRelease = Promise.withResolvers<void>();
    const wire = fakeWire((method) => method === 'thread/resume' ? { thread: { id: 'retained-thread' } } : method === 'mcpServerStatus/list' ? { data: [palette, sibling].map((row) => ({ name: row.id, authStatus: 'unsupported', runtimeStatus: 'connected' })) } : HANDSHAKE(method), () => false, () => closeRelease.promise);
    const { emitted, onEvent, event } = observedEvents();
    const onExited = jest.fn();
    const session = new AppServerSession({ cwd, codexRoot, captureRoot: mkdtempSync(join(scratch, 'revoked-capture-')), connect: wire.connect, onEvent, onState: () => undefined, onConnection: () => undefined, onExited });
    cleanups.push(async () => { closeRelease.resolve(); await session.close(); });
    session.open();
    await event((entry) => entry.type === 'session.settings' && entry.connectors?.servers.find((row) => row.id === palette.id)?.state === 'connected');
    session.prompt('Remember the violet palette');
    await wire.replied('turn/start');
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
    if (change === 'disable') expect(session.actOnConnector(palette.id, { ...palette.project!, enabled: false })).toBe(true);
    else {
      writeFileSync(path, JSON.stringify({ mcpServers: { ...(change === 'edit' ? { palette: { command: 'changed-node' } } : {}), companion } }));
      expect(session.actOnConnector(palette.id, { ...palette.project!, enabled: true })).toBe(false);
    }
    expect(wire.closed).toBe(true);
    expect(session.isStreaming).toBe(false);
    expect(foldSessionState(emitted).connectors?.servers.find((row) => row.id === palette.id)?.state).toBe('connected');
    const beforeStaleCallbacks = emitted.length;
    wire.exit();
    wire.frame({ method: 'item/started', params: { item: { type: 'mcpToolCall', id: 'stale', server: palette.id, tool: 'read_palette', arguments: {} } } });
    await wire.ask('item/tool/call', 'stale-request', { threadId: 'retained-thread', callId: 'stale-call', tool: 'read_palette', arguments: {} });
    expect(emitted).toHaveLength(beforeStaleCallbacks);
    expect(onExited).not.toHaveBeenCalled();
    closeRelease.resolve();
    await event((entry) => entry.type === 'session.settings' && entry.connectors !== undefined && entry.connectors !== null && (change === 'remove' ? !entry.connectors.servers.some((row) => row.id === palette.id) : entry.connectors.servers.find((row) => row.id === palette.id)?.state === 'off'));
    expect(await session.needsConnectorRestart()).toBe(true);
    expect(storedAppServerThread(cwd)).toBe('retained-thread');
    if (change === 'edit') {
      const edited = foldSessionState(emitted).connectors!.servers.find((row) => row.id === palette.id)!;
      expect(session.actOnConnector(edited.id, { ...edited.project!, enabled: true })).toBe(true);
      expect(await session.needsConnectorRestart()).toBe(true);
    }
    const history = session.eventsSince();
    await session.close();
    const resumedWire = fakeWire((method) => method === 'thread/resume' ? { thread: { id: 'retained-thread' } } : method === 'mcpServerStatus/list' ? { data: [] } : HANDSHAKE(method));
    const resumed = new AppServerSession({ cwd, codexRoot, captureRoot: mkdtempSync(join(scratch, 'revoked-resume-')), restoredEvents: history, connect: resumedWire.connect, onEvent: () => undefined, onState: () => undefined, onConnection: () => undefined });
    cleanups.push(() => resumed.close());
    resumed.open();
    const resume = await resumedWire.next('thread/resume');
    expect(resume.params).toMatchObject({ threadId: 'retained-thread', config: codexProjectConfig({ [sibling.id]: companion, ...(change === 'edit' ? { [palette.id]: { command: 'changed-node' } } : {}) }) });
    expect(resumed.eventsSince()).toContainEqual(expect.objectContaining({ type: 'message.user', text: 'Remember the violet palette' }));
    expect(resumed.prompt('Continue with the current approvals')).toBe(true);
    await resumedWire.next('turn/start');
    expect(resumedWire.sent.some((request) => request.method === 'thread/start')).toBe(false);
  });

  for (const fallback of ['idle-gap', 'rejected-steer'] as const) {
    it.each(['stop', 'close', 'fail'] as const)(`keeps origin/main delivery and discard behavior with connectors off during ${fallback} and %s`, async (ending) => {
      process.env['STUDIO_FLAGS'] = '';
      const cwd = mkdtempSync(join(scratch, 'flag-off-fallback-'));
      writeFileSync(join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { palette: { command: 'node' } } }));
      const refused = Promise.withResolvers<unknown>();
      const secondStart = Promise.withResolvers<unknown>();
      let starts = 0;
      const wire = fakeWire((method) => {
        if (method === 'turn/steer') return refused.promise;
        if (method === 'turn/start' && ++starts === 2) return secondStart.promise;
        return HANDSHAKE(method);
      });
      const { emitted, onEvent, event } = observedEvents();
      const synchronize = jest.spyOn(ProjectConnectors.prototype, 'synchronize');
      const session = new AppServerSession({ cwd, codexRoot, captureRoot: mkdtempSync(join(scratch, 'flag-off-fallback-capture-')), connect: wire.connect, onEvent, onState: () => undefined, onConnection: () => undefined });
      cleanups.push(() => session.close());
      try {
        session.open();
        await wire.next('thread/start');
        session.prompt('first');
        await wire.replied('turn/start');
        wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
        if (fallback === 'idle-gap') {
          wire.frame({ method: 'thread/status/changed', params: { threadId: 'thread-1', status: { type: 'active' } } });
          wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
        }
        session.prompt('legacy fallback');
        if (fallback === 'rejected-steer') {
          await wire.next('turn/steer');
          wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
          refused.reject(new Error('the turn already ended'));
        } else wire.frame({ method: 'thread/status/changed', params: { threadId: 'thread-1', status: { type: 'idle' } } });
        await wire.next('turn/start', 1);
        const message = ofType(emitted, 'message.user').find((entry) => entry.text === 'legacy fallback')!;
        expect(ofType(emitted, 'message.delivery').filter((entry) => entry.messageId === message.messageId).map((entry) => entry.outcome)).toEqual(['delivered']);
        if (ending === 'fail') {
          secondStart.reject(new Error('legacy start failed'));
          await event((entry) => entry.type === 'session.error' && entry.message === 'legacy start failed');
        } else {
          if (ending === 'stop') await session.interrupt();
          else await session.close();
          secondStart.resolve({ turn: { id: 'turn-2' } });
        }
        await session.close();
        expect(ofType(emitted, 'message.delivery').filter((entry) => entry.messageId === message.messageId).map((entry) => entry.outcome)).toEqual(['delivered']);
        expect(synchronize).not.toHaveBeenCalled();
        expect(wire.sent.some((request) => request.method === 'mcpServerStatus/list')).toBe(false);
      } finally { secondStart.resolve({}); synchronize.mockRestore(); }
    });
  }

  it.each(['reject', 'throw'] as const)('keeps a %s shutdown failed without retrying admission or claiming Off, then retries only the explicit owner', async (failure) => {
    const cwd = mkdtempSync(join(scratch, 'failed-runtime-stop-'));
    writeFileSync(join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { palette: { command: 'node' } } }));
    const approvals = new ProjectConnectors(cwd, async () => {});
    await approvals.synchronize();
    const row = approvals.inventory([])[0]!;
    approvals.approve(row.id, { ...row.project!, enabled: true });
    approvals.close();
    const firstClose = Promise.withResolvers<void>();
    const retryClose = Promise.withResolvers<void>();
    let closes = 0;
    const wire = fakeWire((method) => method === 'mcpServerStatus/list' ? { data: [{ name: row.id, authStatus: 'unsupported', runtimeStatus: 'connected' }] } : HANDSHAKE(method), () => false, () => {
      closes += 1;
      if (closes !== 1) return retryClose.promise;
      if (failure === 'throw') throw new Error('Authorization: Bearer private-header-value');
      return firstClose.promise;
    });
    const { emitted, onEvent, event } = observedEvents();
    const session = new AppServerSession({ cwd, codexRoot, captureRoot: mkdtempSync(join(scratch, 'failed-stop-capture-')), connect: wire.connect, onEvent, onState: () => undefined, onConnection: () => undefined });
    cleanups.push(async () => { retryClose.resolve(); await session.close(); });
    session.open();
    await event((entry) => entry.type === 'session.settings' && entry.connectors?.servers[0]?.state === 'connected');
    expect(session.actOnConnector(row.id, { ...row.project!, enabled: false })).toBe(true);
    expect(closes).toBe(1);
    if (failure === 'reject') firstClose.reject(new Error('Authorization: Bearer private-header-value'));
    await event((entry) => entry.type === 'session.settings' && entry.connectors?.unavailable === true && entry.connectors.servers[0]?.state === 'failed');
    expect(JSON.stringify(emitted)).not.toContain('private-header-value');
    expect(await session.needsConnectorRestart()).toBe(false);
    expect(await session.needsConnectorRestart()).toBe(false);
    expect(closes).toBe(1);
    expect(ofType(emitted, 'session.settings').some((entry) => entry.connectors?.servers[0]?.state === 'off')).toBe(false);
    expect(session.actOnConnector(row.id)).toBe(true);
    expect(closes).toBe(2);
    firstClose.resolve();
    expect(session.actOnConnector(row.id)).toBe(false);
    expect(foldSessionState(emitted).connectors?.servers[0]?.state).toBe('failed');
    retryClose.resolve();
    await event((entry) => entry.type === 'session.settings' && entry.connectors?.servers[0]?.state === 'off');
    expect(await session.needsConnectorRestart()).toBe(true);
    expect(closes).toBe(2);
  });

  for (const fallback of ['idle-gap', 'rejected-steer'] as const) {
    it.each(['edit', 'disable'])(`refuses ${fallback} fallback on an obsolete project connector configuration after %s`, async (change) => {
      const cwd = mkdtempSync(join(scratch, 'fallback-connectors-cwd-'));
      const path = join(cwd, '.mcp.json');
      writeFileSync(path, JSON.stringify({ mcpServers: { palette: { command: 'node' } } }));
      const approvals = new ProjectConnectors(cwd, async () => {});
      await approvals.synchronize();
      const row = approvals.inventory([])[0]!;
      approvals.approve(row.id, { ...row.project!, enabled: true });
      approvals.close();
      const pending = Promise.withResolvers<unknown>();
      const wire = fakeWire((method) => method === 'turn/steer' ? pending.promise : method === 'mcpServerStatus/list' ? { data: [{ name: row.id, authStatus: 'unsupported', runtimeStatus: 'connected' }] } : HANDSHAKE(method));
      const { emitted, onEvent, event } = observedEvents();
      const session = new AppServerSession({ cwd, codexRoot, captureRoot: mkdtempSync(join(scratch, 'fallback-capture-')), connect: wire.connect, onEvent, onState: () => undefined, onConnection: () => undefined });
      cleanups.push(() => session.close());
      session.open();
      await event((entry) => entry.type === 'session.settings' && entry.connectors?.servers[0]?.state === 'connected');
      session.prompt('first');
      await wire.replied('turn/start');
      wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
      if (change === 'edit') writeFileSync(path, JSON.stringify({ mcpServers: { palette: { command: 'changed-node' } } }));
      if (fallback === 'idle-gap') {
        wire.frame({ method: 'thread/status/changed', params: { threadId: 'thread-1', status: { type: 'active', activeFlags: [] } } });
        wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
      }
      session.prompt('use the palette next');
      if (fallback === 'rejected-steer') {
        await wire.next('turn/steer');
        if (change === 'disable') session.actOnConnector(row.id, { ...row.project!, enabled: false });
        wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
        pending.reject(new Error('the turn already ended'));
      } else {
        wire.frame({ method: 'thread/status/changed', params: { threadId: 'thread-1', status: { type: 'idle' } } });
        if (change === 'disable') session.actOnConnector(row.id, { ...row.project!, enabled: false });
      }
      await event((entry) => entry.type === 'message.delivery' && entry.outcome === 'discarded');
      expect(wire.sent.filter((sent) => sent.method === 'turn/start')).toHaveLength(1);
      const message = ofType(emitted, 'message.user').find((event) => event.text === 'use the palette next')!;
      expect(ofType(emitted, 'message.delivery').filter((event) => event.messageId === message.messageId).map((event) => event.outcome)).toEqual(['discarded']);
      if (change === 'edit') await event((entry) => entry.type === 'session.error' && entry.message === t('chat.error.sendFailed'));
      expect(session.isStreaming).toBe(false);
      expect(await session.needsConnectorRestart()).toBe(true);
    });
  }

  it.each(['edit', 'stop', 'close', 'fail'])('keeps a fallback message pending until final connector preflight and settles that same owner on %s', async (action) => {
    const cwd = mkdtempSync(join(scratch, 'late-fallback-cwd-'));
    const path = join(cwd, '.mcp.json');
    writeFileSync(path, JSON.stringify({ mcpServers: { palette: { command: 'node' } } }));
    const approvals = new ProjectConnectors(cwd, async () => {});
    await approvals.synchronize();
    const row = approvals.inventory([])[0]!;
    approvals.approve(row.id, { ...row.project!, enabled: true });
    approvals.close();
    const rejected = Promise.withResolvers<unknown>();
    const wire = fakeWire((method) => method === 'turn/steer' ? rejected.promise : method === 'mcpServerStatus/list' ? { data: [] } : HANDSHAKE(method));
    const { emitted, onEvent, event } = observedEvents();
    const session = new AppServerSession({ cwd, codexRoot, captureRoot: mkdtempSync(join(scratch, 'late-fallback-capture-')), connect: wire.connect, onEvent, onState: () => undefined, onConnection: () => undefined });
    cleanups.push(() => session.close());
    session.open();
    await wire.next('thread/start');
    session.prompt('first');
    await wire.replied('turn/start');
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
    session.prompt('keep this message');
    await wire.next('turn/steer');
    const entered = Promise.withResolvers<ProjectConnectors>();
    const release = Promise.withResolvers<void>();
    const synchronize = ProjectConnectors.prototype.synchronize;
    let held = false;
    const spy = jest.spyOn(ProjectConnectors.prototype, 'synchronize').mockImplementation(async function (this: ProjectConnectors) {
      await synchronize.call(this);
      if (!held) { held = true; entered.resolve(this); await release.promise; if (action === 'fail') throw new Error('connector preflight failed'); }
    });
    try {
      wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
      rejected.reject(new Error('the turn already ended'));
      const owner = await entered.promise;
      const message = ofType(emitted, 'message.user').find((event) => event.text === 'keep this message')!;
      expect(ofType(emitted, 'message.delivery').filter((event) => event.messageId === message.messageId)).toEqual([]);
      if (action === 'edit') {
        writeFileSync(path, JSON.stringify({ mcpServers: { palette: { command: 'changed-node' } } }));
        await synchronize.call(owner);
      } else if (action !== 'fail') {
        const cancelled = action === 'stop' ? session.interrupt() : session.close();
        release.resolve();
        await cancelled;
      }
      release.resolve();
      await event((entry) => entry.type === 'message.delivery' && entry.messageId === message.messageId);
      const delivery = action === 'fail' ? 'delivered' : 'discarded';
      expect(ofType(emitted, 'message.delivery').filter((event) => event.messageId === message.messageId).map((event) => event.outcome)).toEqual([delivery]);
      expect(wire.sent.filter((sent) => sent.method === 'turn/start')).toHaveLength(action === 'fail' ? 2 : 1);
      await session.close();
      expect(ofType(emitted, 'message.delivery').filter((event) => event.messageId === message.messageId).map((event) => event.outcome)).toEqual([delivery]);
    } finally { release.resolve(); spy.mockRestore(); }
  });
  it('uses the active thread for every page and publishes before a prompt', async () => {
    const cwd = mkdtempSync(join(scratch, 'connectors-cwd-'));
    const wire = fakeWire((method, params) => {
      if (method !== 'mcpServerStatus/list') return HANDSHAKE(method);
      const page = params as { cursor?: string };
      return page.cursor === undefined ? { data: [{ name: 'renamed', authStatus: 'oAuth', runtimeStatus: 'connected', httpOrigin: 'https://mcp.figma.com' }], nextCursor: 'page-2' } : { data: [{ name: 'Search', authStatus: 'notLoggedIn', runtimeStatus: 'failed', toolsError: 'secret' }], nextCursor: null };
    });
    const emitted: StudioEvent[] = [];
    const session = new AppServerSession({ cwd, codexRoot, captureRoot: mkdtempSync(join(scratch, 'connectors-capture-')), connect: wire.connect, onEvent: (event) => emitted.push(event), onState: () => undefined, onConnection: () => undefined });
    cleanups.push(() => session.close());
    session.open();
    await until(() => foldSessionState(emitted).connectors?.servers.length === 2);
    const reads = wire.sent.filter((item) => item.method === 'mcpServerStatus/list');
    expect(reads.map((item) => item.params)).toEqual([{ threadId: 'thread-1', detail: 'toolsAndAuthOnly' }, { threadId: 'thread-1', detail: 'toolsAndAuthOnly', cursor: 'page-2' }]);
    expect(reads.every((item) => item.timeoutMs === 15000)).toBe(true);
    expect(wire.sent.filter((item) => item.method === 'thread/start')).toHaveLength(1);
    expect(wire.sent.some((item) => item.method === 'turn/start')).toBe(false);
    expect(foldSessionState(emitted).connectors?.servers.map((server) => server.state)).toEqual(['connected', 'needs-sign-in']);
    expect(JSON.stringify(foldSessionState(emitted).connectors)).not.toContain('secret');
    wire.exit();
    expect(foldSessionState(emitted).connectors).toEqual({ servers: [], unavailable: true });
  });
});

describe('Codex skill discovery and invocation', () => {
  it('steers a question answer with its selected skill and context intact', async () => {
    const cwd = mkdtempSync(join(scratch, 'question-skills-cwd-'));
    const skill = { name: 'brand', description: 'Use the palette', path: join(cwd, '.agents/skills/brand/SKILL.md'), enabled: true };
    const wire = fakeWire((method) => method === 'skills/list' ? { data: [{ cwd, skills: [skill], errors: [] }] } : HANDSHAKE(method));
    const session = new AppServerSession({ cwd, codexRoot, captureRoot: mkdtempSync(join(scratch, 'question-skills-capture-')), connect: wire.connect, onEvent: () => undefined, onState: () => undefined, onConnection: () => undefined });
    cleanups.push(() => session.close());
    session.open();
    await until(() => wire.sent.some((item) => item.method === 'thread/start'));
    session.prompt('first');
    await until(() => wire.sent.some((item) => item.method === 'turn/start'));
    askUserInput(wire, 'brand-question', 'brand-question-tool', [RAW_QUESTION]);
    expect(session.answerQuestion('Use violet in the header', [{ kind: 'skill', name: 'brand', description: 'Use the palette', agent: 'codex', path: skill.path }], 'Keep the footer quiet')).toBe(true);
    await until(() => wire.sent.some((item) => item.method === 'turn/steer'));
    const input = (wire.sent.find((item) => item.method === 'turn/steer')!.params as { input: unknown[] }).input;
    expect(input).toContainEqual({ type: 'skill', name: 'brand', path: skill.path });
    expect(JSON.stringify(input)).toContain('Use violet in the header');
    expect(JSON.stringify(input)).toContain('Keep the footer quiet');
  });

  it('uses scoped enabled metadata, sends typed skills and refreshes on change', async () => {
    const cwd = mkdtempSync(join(scratch, 'skills-cwd-'));
    const skill = { name: 'brand', description: 'Use the palette', path: join(cwd, '.agents/skills/brand/SKILL.md'), enabled: true };
    let skills = [skill, { ...skill, name: 'disabled', enabled: false }];
    const emitted: StudioEvent[] = [];
    const wire = fakeWire((method) => method === 'skills/list' ? { data: [{ cwd, skills, errors: [] }] } : HANDSHAKE(method));
    const session = new AppServerSession({ cwd, codexRoot, captureRoot: mkdtempSync(join(scratch, 'skills-capture-')), connect: wire.connect, onEvent: (event) => emitted.push(event), onState: () => undefined, onConnection: () => undefined });
    cleanups.push(() => session.close());
    session.open();
    await until(() => wire.sent.some((item) => item.method === 'thread/start'));
    expect(foldSessionState(emitted).skills?.map((item) => item.name)).toEqual(['brand']);
    const attachment = { kind: 'skill' as const, name: 'brand', description: 'Use the palette', agent: 'codex' as const, path: skill.path };
    expect(session.prompt('header please', [attachment])).toBe(true);
    await until(() => wire.sent.some((item) => item.method === 'turn/start'));
    const turn = wire.sent.find((item) => item.method === 'turn/start');
    expect(turn).toBeDefined();
    const input = (turn!.params as { input: unknown[] }).input;
    expect(input).toContainEqual({ type: 'skill', name: 'brand', path: skill.path });
    skills = [{ ...skill, name: 'audit' }];
    wire.frame({ method: 'skills/changed' });
    await until(() => foldSessionState(emitted).skills?.[0]?.name === 'audit');
    expect(session.prompt('again', [attachment])).toBe(false);
    skills = [];
    await session.refreshSkills();
    expect(foldSessionState(emitted).skills).toEqual([]);
  });
});

const ofType = <T extends StudioEvent['type']>(
  emitted: StudioEvent[],
  type: T,
): Extract<StudioEvent, { type: T }>[] =>
  emitted.filter((e): e is Extract<StudioEvent, { type: T }> => e.type === type);

/** Throws rather than yielding `undefined`, which `toEqual` accepts as a passing shape. */
const idOf = (row: { messageId?: string } | undefined): string => {
  if (row?.messageId === undefined) throw new Error('row has no messageId');
  return row.messageId;
};

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 50 && !check(); i++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  if (!check()) throw new Error('condition never held');
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  jest.useRealTimers();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** A transcript as it comes off disk: `restore()` restamps the session, ids and sequence. */
const savedConversation = (cwd: string): StudioEvent[] => [
  { type: 'session.started', sessionId: 'a-earlier', cwd, eventId: 'e1', seq: 1, ts: 1, harnessId: 'codex' },
  { type: 'message.user', sessionId: 'a-earlier', cwd, eventId: 'e2', seq: 2, ts: 2, turnId: 't1', messageId: 'm1', text: 'Make the hero two columns' },
  { type: 'text.start', sessionId: 'a-earlier', cwd, eventId: 'e3', seq: 3, ts: 3, blockId: 'b1' },
  { type: 'text.end', sessionId: 'a-earlier', cwd, eventId: 'e4', seq: 4, ts: 4, blockId: 'b1', text: 'Done — two columns at desktop widths' },
];

/** The last prompt before the update: its turn died with the runtime, so the failed turn is still open above the refusal. */
const failedLastTurn = (cwd: string): StudioEvent[] => [
  { type: 'message.user', sessionId: 'a-earlier', cwd, eventId: 'f1', seq: 5, ts: 5, turnId: 't2', messageId: 'm2', text: 'Keep this project working' },
  { type: 'session.error', sessionId: 'a-earlier', cwd, eventId: 'f2', seq: 6, ts: 6, message: t('chat.codex.notRunning'), code: 'unknown' },
  { type: 'turn.ended', sessionId: 'a-earlier', cwd, eventId: 'f3', seq: 7, ts: 7, turnId: 't2', stopReason: 'failed' },
];

/** Opens a project whose stored thread codex no longer has, and settles after the fresh thread opens. */
async function refusedResume(cwd: string, threadId: string, restoredEvents: StudioEvent[], typed?: string) {
  rememberAppServerThread(cwd, threadId);
  const wire = fakeWire((method) => {
    if (method === 'thread/resume') throw new Error('no such thread');
    return HANDSHAKE(method);
  });
  const emitted: StudioEvent[] = [];
  const { promise: prepared, resolve: finish } = Promise.withResolvers<void>();
  const session = new AppServerSession({
    cwd,
    codexRoot,
    captureRoot: mkdtempSync(join(scratch, 'refused-resume-capture-')),
    restoredEvents,
    // Held only for a typed prompt, which must reach the log before the thread is settled.
    ...(typed === undefined ? {} : { prepare: () => prepared }),
    // Present so the greeting the assertions rule out is one this session could have pushed.
    workspace: { sourceRepoName: 'notes', workspaceName: 'notes', branchName: 'onlook/notes', baseBranch: 'main' },
    connect: wire.connect,
    onEvent: (event) => emitted.push(event),
    onState: () => undefined,
    onConnection: () => undefined,
  });
  cleanups.push(() => session.close());
  session.open();
  if (typed !== undefined) expect(session.prompt(typed)).toBe(true);
  finish();
  // Pushed just below the refusal branch, so its arrival settles what that branch did and did not add.
  await until(() => ofType(emitted, 'session.settings').some((event) => event.permissionModes !== undefined));
  return { wire, emitted, session };
}

/** Carried by the stopped prompt only, so the wire can be checked for an attachment that rode along behind it. */
const STOPPED_ELEMENT: ElementEvidence = {
  kind: 'element',
  id: 'hero-heading',
  tag: 'h1',
  domPath: 'body > main:nth-of-type(1) > h1:nth-of-type(1)',
  outerHtmlSnippet: '<h1>Ship the hero</h1>',
  textContent: 'Ship the hero',
  classes: ['hero'],
  frameUrl: 'http://localhost:3000/',
};

describe('a ChatGPT sign-in that owns setup', () => {
  it('lets a project opened behind it send a prompt instead of waiting the login out (ONL-3107)', async () => {
    const savedCache = process.env['STUDIO_CODEX_CACHE_ROOT'];
    process.env['STUDIO_CODEX_CACHE_ROOT'] = mkdtempSync(join(scratch, 'login-cache-'));
    cpSync(codexRoot, codexInstallRoot(), { recursive: true });
    cleanups.push(async () => {
      if (savedCache === undefined) delete process.env['STUDIO_CODEX_CACHE_ROOT'];
      else process.env['STUDIO_CODEX_CACHE_ROOT'] = savedCache;
    });
    const savedCodexRoot = process.env['STUDIO_CODEX_ROOT'];
    delete process.env['STUDIO_CODEX_ROOT'];
    if (savedCodexRoot !== undefined) cleanups.push(async () => { process.env['STUDIO_CODEX_ROOT'] = savedCodexRoot; });
    // Never settles on its own: the user is still on the ChatGPT page, where the login may sit for its full ten minutes.
    const completed = Promise.withResolvers<LoginOutcome>();
    const opened = Promise.withResolvers<void>();
    const codexHost = registerCodexHost({
      startLogin: async () => ({ authUrl: 'https://example.test/auth', loginId: 'fixture', completed: completed.promise, cancel: async () => { completed.resolve({ success: false }); } }),
      openExternal: async () => { opened.resolve(); },
      validate: async () => { throw new Error('the login owns setup'); },
      acquire: async () => { throw new Error('the login owns setup'); },
    });
    codexHost.signIn();
    await opened.promise;

    const wire = fakeWire(HANDSHAKE);
    const emitted: StudioEvent[] = [];
    const session = new AppServerSession({
      cwd: mkdtempSync(join(scratch, 'signing-in-cwd-')),
      codexRoot,
      captureRoot: mkdtempSync(join(scratch, 'signing-in-capture-')),
      prepare: prepareCodexForSession,
      connect: wire.connect,
      onEvent: (event) => emitted.push(event),
      onState: () => undefined,
      onConnection: () => undefined,
    });
    cleanups.push(() => session.close());
    // Leaves no login owning the module-level host for whatever runs next in this file.
    cleanups.push(() => codexHost.cancelSignIn());
    session.open();
    expect(session.prompt('Make the hero bigger')).toBe(true);
    await until(() => wire.sent.some((request) => request.method === 'turn/start'));
    expect(codexHost.current()).toStrictEqual({ status: 'signing-in', authUrl: 'https://example.test/auth' });
    expect(ofType(emitted, 'session.error')).toHaveLength(0);
  });
});

describe('a runtime upgrade during project startup', () => {
  it('restores a previously set-up runtime on a new launch before a session sends its queued prompt', async () => {
    const previousCache = process.env['STUDIO_CODEX_CACHE_ROOT'];
    const previousRoot = process.env['STUDIO_CODEX_ROOT'];
    delete process.env['STUDIO_CODEX_ROOT'];
    process.env['STUDIO_CODEX_CACHE_ROOT'] = mkdtempSync(join(scratch, 'restore-cache-'));
    cleanups.push(async () => {
      if (previousCache === undefined) delete process.env['STUDIO_CODEX_CACHE_ROOT'];
      else process.env['STUDIO_CODEX_CACHE_ROOT'] = previousCache;
      if (previousRoot === undefined) delete process.env['STUDIO_CODEX_ROOT'];
      else process.env['STUDIO_CODEX_ROOT'] = previousRoot;
    });
    const managedRoot = codexInstallRoot();
    cpSync(codexRoot, managedRoot, { recursive: true });
    await registerCodexHost({ validate: async () => ({ outcome: 'ok', message: 'signed in' }) }).preCheck();
    rmSync(managedRoot, { recursive: true, force: true });
    const release = Promise.withResolvers<void>();
    let acquisitions = 0;
    const host = registerCodexHost({
      acquire: async () => {
        acquisitions += 1;
        await release.promise;
        cpSync(codexRoot, managedRoot, { recursive: true });
        return { outcome: 'ok', root: managedRoot, bin: join(managedRoot, 'codex'), downloaded: true };
      },
      validate: async () => ({ outcome: 'ok', message: 'signed in' }),
    });
    const boot = host.preCheck();
    const wire = fakeWire(HANDSHAKE);
    const emitted: StudioEvent[] = [];
    const session = new AppServerSession({
      cwd: mkdtempSync(join(scratch, 'restored-cwd-')),
      codexRoot: managedRoot,
      captureRoot: mkdtempSync(join(scratch, 'restored-capture-')),
      prepare: prepareCodexForSession,
      connect: wire.connect,
      onEvent: (event) => emitted.push(event),
      onState: () => undefined,
      onConnection: () => undefined,
    });
    cleanups.push(() => session.close());
    session.open();
    expect(session.prompt('Make the heading larger')).toBe(true);
    expect(wire.sent).toHaveLength(0);
    release.resolve();
    await boot;
    await until(() => wire.sent.some((request) => request.method === 'turn/start'));
    expect(acquisitions).toBe(1);
    expect(host.current().status).toBe('ready');
    expect(ofType(emitted, 'session.error')).toHaveLength(0);
  });

  it('offers setup without a refusal error or a running turn when preparation needs consent or a retry', async () => {
    const wire = fakeWire(HANDSHAKE);
    const emitted: StudioEvent[] = [];
    const connections: AgentConnection[] = [];
    const preparation = Promise.withResolvers<void | false>();
    const session = new AppServerSession({
      cwd: mkdtempSync(join(scratch, 'setup-needed-cwd-')),
      codexRoot,
      captureRoot: mkdtempSync(join(scratch, 'setup-needed-capture-')),
      prepare: () => preparation.promise,
      connect: wire.connect,
      onEvent: (event) => emitted.push(event),
      onState: () => undefined,
      onConnection: (connection) => connections.push(connection),
    });
    cleanups.push(() => session.close());
    session.open();
    expect(session.prompt('Make the heading larger')).toBe(true);
    preparation.resolve(false);
    await until(() => connections.some((connection) => connection.status === 'cli_missing') && !session.isStreaming);
    expect(ofType(emitted, 'session.error')).toHaveLength(0);
    expect(wire.sent).toHaveLength(0);
  });

  it('waits for installation before checking health or sending a queued prompt', async () => {
    const root = mkdtempSync(join(scratch, 'upgraded-codex-'));
    const wire = fakeWire(HANDSHAKE);
    const emitted: StudioEvent[] = [];
    const { promise: prepared, resolve: finish } = Promise.withResolvers<void>();
    const session = new AppServerSession({
      cwd: mkdtempSync(join(scratch, 'upgraded-cwd-')),
      codexRoot: root,
      captureRoot: mkdtempSync(join(scratch, 'upgraded-capture-')),
      prepare: () => prepared,
      connect: wire.connect,
      onEvent: (event) => emitted.push(event),
      onState: () => undefined,
      onConnection: () => undefined,
    });
    cleanups.push(() => session.close());
    session.open();
    expect(session.prompt('Continue our design')).toBe(true);
    await Promise.resolve();
    expect(wire.sent).toHaveLength(0);
    expect(ofType(emitted, 'session.error')).toHaveLength(0);
    for (const name of ['codex', 'codex-code-mode-host']) {
      const path = join(root, name);
      writeFileSync(path, '#!/bin/sh\nexit 1\n');
      chmodSync(path, 0o755);
    }
    finish();
    await until(() => wire.sent.some((request) => request.method === 'turn/start'));
    expect(ofType(emitted, 'session.error')).toHaveLength(0);
  });

  it('reports the turn an install failure abandoned, instead of leaving it open (ONL-2863)', async () => {
    const wire = fakeWire(HANDSHAKE);
    const emitted: StudioEvent[] = [];
    const turns: TurnSummary[] = [];
    const { promise: prepared, reject: failInstall } = Promise.withResolvers<void>();
    const session = new AppServerSession({
      cwd: mkdtempSync(join(scratch, 'failed-upgrade-cwd-')),
      codexRoot,
      captureRoot: mkdtempSync(join(scratch, 'failed-upgrade-capture-')),
      prepare: () => prepared,
      connect: wire.connect,
      onEvent: (event) => emitted.push(event),
      onState: () => undefined,
      onTurnEnded: (summary) => turns.push(summary),
      onConnection: () => undefined,
    });
    cleanups.push(() => session.close());
    session.open();
    expect(session.prompt('Keep going on the hero')).toBe(true);
    failInstall(new Error('the download did not finish'));
    // The turn opened with the prompt; the download it waited on is the one ONL-2925 introduced.
    await until(() => turns.length > 0);
    expect(turns.map((summary) => summary.stopReason)).toEqual(['error']);
    expect(ofType(emitted, 'turn.ended').at(-1)?.stopReason).toBe('error');
    expect(session.isTurnLive).toBe(false);
  });

  it('drops a prompt stopped while its runtime installs, and sends the next one', async () => {
    const wire = fakeWire(HANDSHAKE);
    const emitted: StudioEvent[] = [];
    const states: BackendState[] = [];
    const turns: TurnSummary[] = [];
    const { promise: prepared, resolve: finish } = Promise.withResolvers<void>();
    const session = new AppServerSession({
      cwd: mkdtempSync(join(scratch, 'stopped-upgrade-cwd-')),
      codexRoot,
      captureRoot: mkdtempSync(join(scratch, 'stopped-upgrade-capture-')),
      prepare: () => prepared,
      connect: wire.connect,
      onEvent: (event) => emitted.push(event),
      onState: (state) => states.push(state),
      onTurnEnded: (summary) => turns.push(summary),
      onConnection: () => undefined,
    });
    cleanups.push(() => session.close());
    session.open();
    expect(session.prompt('Keep going on the hero')).toBe(true);
    expect(session.isTurnLive).toBe(true);
    await session.interrupt();
    // Stop settles here, not when the download ends: the row would otherwise stay live for the whole install.
    expect(session.isTurnLive).toBe(false);
    expect(states.at(-1)?.isStreaming).toBe(false);
    expect(idOf(ofType(emitted, 'message.delivery').at(-1))).toBe(idOf(ofType(emitted, 'message.user').at(-1)));
    expect(ofType(emitted, 'message.delivery').at(-1)?.outcome).toBe('discarded');
    // The turn opened with the prompt, so Stop closes its books here too, and as a Stop rather than a provider fault (ONL-2863).
    expect(turns.map((summary) => summary.stopReason)).toEqual(['interrupted']);
    expect(ofType(emitted, 'turn.ended').at(-1)?.stopReason).toBe('interrupted');
    finish();
    await until(() => wire.sent.some((request) => request.method === 'thread/start'));
    expect(session.isTurnLive).toBe(false);
    expect(states.at(-1)?.isStreaming).toBe(false);
    expect(ofType(emitted, 'session.error')).toHaveLength(0);
    // The run it parked wakes with the books already closed, so it reports nothing a second time.
    expect(turns).toHaveLength(1);

    // The next prompt's own turn is the settled point: by the time it reaches the wire the stopped one has long resumed, so one `turn/start` is the whole claim.
    expect(session.prompt('Try the footer instead')).toBe(true);
    await until(() => wire.sent.some((request) => request.method === 'turn/start'));
    const started = wire.sent.filter((request) => request.method === 'turn/start');
    expect(started).toHaveLength(1);
    expect(JSON.stringify(started[0]?.params)).toContain('Try the footer instead');
    expect(JSON.stringify(wire.sent)).not.toContain('Keep going on the hero');
  });

  it('leaves the next prompt working when the one stopped before readiness wakes', async () => {
    const { promise: turnAnswer, resolve: answerTurn } = Promise.withResolvers<unknown>();
    const wire = fakeWire((method) => (method === 'turn/start' ? turnAnswer : HANDSHAKE(method)));
    const emitted: StudioEvent[] = [];
    const states: BackendState[] = [];
    const turns: TurnSummary[] = [];
    const { promise: prepared, resolve: finish } = Promise.withResolvers<void>();
    const session = new AppServerSession({
      cwd: mkdtempSync(join(scratch, 'stale-run-cwd-')),
      codexRoot,
      captureRoot: mkdtempSync(join(scratch, 'stale-run-capture-')),
      prepare: () => prepared,
      connect: wire.connect,
      onEvent: (event) => emitted.push(event),
      onState: (state) => states.push(state),
      onTurnEnded: (summary) => turns.push(summary),
      onConnection: () => undefined,
    });
    cleanups.push(() => session.close());
    session.open();
    expect(session.prompt('Keep going on the hero', [STOPPED_ELEMENT])).toBe(true);
    await session.interrupt();
    // Both before the install resolves: the stopped run is still parked on readiness when this one takes the row.
    expect(session.prompt('Try the footer instead')).toBe(true);
    expect(session.isTurnLive).toBe(true);
    finish();
    await until(() => wire.sent.some((request) => request.method === 'turn/start'));
    // The stopped run woke and found its place in line taken; the unit it gives back is not this turn's.
    expect(session.isTurnLive).toBe(true);
    expect(states.at(-1)?.isStreaming).toBe(true);
    const started = wire.sent.filter((request) => request.method === 'turn/start');
    expect(started).toHaveLength(1);
    expect(JSON.stringify(started[0]?.params)).toContain('Try the footer instead');
    expect(JSON.stringify(wire.sent)).not.toContain('Keep going on the hero');
    expect(JSON.stringify(wire.sent)).not.toContain(STOPPED_ELEMENT.outerHtmlSnippet);
    // The books the stale run gave back are the count's, not the turn's: only its own Stop is
    // reported, and the turn this prompt opened is still running.
    expect(turns.map((summary) => summary.stopReason)).toEqual(['interrupted']);
    expect(ofType(emitted, 'turn.ended')).toHaveLength(1);
    answerTurn({ turn: { id: 'turn-1' } });
    wire.frame({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
    await until(() => !session.isStreaming);
    expect(session.isTurnLive).toBe(false);
    expect(turns).toHaveLength(2);
    expect(ofType(emitted, 'session.error')).toHaveLength(0);
  });

  it('leaves the next prompt working when a turn codex ended settles the one still waiting to start', async () => {
    const { promise: threadAnswer, resolve: openThread } = Promise.withResolvers<unknown>();
    const wire = fakeWire((method) => (method === 'thread/start' ? threadAnswer : HANDSHAKE(method)));
    const emitted: StudioEvent[] = [];
    const session = new AppServerSession({
      cwd: mkdtempSync(join(scratch, 'completed-wake-cwd-')),
      codexRoot,
      captureRoot: mkdtempSync(join(scratch, 'completed-wake-capture-')),
      connect: wire.connect,
      onEvent: (event) => emitted.push(event),
      onState: () => undefined,
      onConnection: () => undefined,
    });
    cleanups.push(() => session.close());
    session.open();
    await until(() => wire.sent.some((request) => request.method === 'thread/start'));
    expect(session.prompt('Keep going on the hero')).toBe(true);
    // The thread's last turn ends while this prompt is still parked: not a Stop, and the same unit.
    wire.frame({ method: 'turn/completed', params: { turn: { status: 'aborted' } } });
    expect(session.isTurnLive).toBe(false);
    expect(session.prompt('Try the footer instead')).toBe(true);
    expect(session.isTurnLive).toBe(true);
    openThread({ thread: { id: 'thread-1' }, model: 'gpt-5.5' });
    await until(() => wire.sent.some((request) => request.method === 'turn/start'));
    expect(session.isTurnLive).toBe(true);
    expect(wire.sent.filter((request) => request.method === 'turn/start')).toHaveLength(1);
    expect(JSON.stringify(wire.sent)).not.toContain('Keep going on the hero');
    expect(ofType(emitted, 'session.error')).toHaveLength(0);
  });

  it('steers a prompt sent while the replacement turn is still unanswered, rather than opening a second one', async () => {
    const { promise: turnAnswer, resolve: answerTurn } = Promise.withResolvers<unknown>();
    const wire = fakeWire((method) => (method === 'turn/start' ? turnAnswer : HANDSHAKE(method)));
    const emitted: StudioEvent[] = [];
    const { promise: prepared, resolve: finish } = Promise.withResolvers<void>();
    const session = new AppServerSession({
      cwd: mkdtempSync(join(scratch, 'stale-steer-cwd-')),
      codexRoot,
      captureRoot: mkdtempSync(join(scratch, 'stale-steer-capture-')),
      prepare: () => prepared,
      connect: wire.connect,
      onEvent: (event) => emitted.push(event),
      onState: () => undefined,
      onConnection: () => undefined,
    });
    cleanups.push(() => session.close());
    session.open();
    expect(session.prompt('Keep going on the hero')).toBe(true);
    await session.interrupt();
    expect(session.prompt('Try the footer instead')).toBe(true);
    finish();
    await until(() => wire.sent.some((request) => request.method === 'turn/start'));
    // Codex has not answered `turn/start` yet, so this one belongs to that turn and not to one of its own.
    expect(session.prompt('And tighten the spacing')).toBe(true);
    answerTurn({ turn: { id: 'turn-1' } });
    await until(() =>
      wire.sent.some((request) => request.method === 'turn/steer') ||
      wire.sent.filter((request) => request.method === 'turn/start').length > 1);
    expect(wire.sent.filter((request) => request.method === 'turn/start')).toHaveLength(1);
    expect(wire.sent.filter((request) => request.method === 'turn/steer')).toHaveLength(1);
    // One turn was asked for, so one `turn/completed` owes nothing further.
    wire.frame({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
    await until(() => !session.isStreaming);
    expect(session.isTurnLive).toBe(false);
    expect(ofType(emitted, 'message.delivery').map((event) => event.outcome)).not.toContain('refused');
  });

  it('does not spend the steer window on the install, so a second prompt is not refused', async () => {
    const { promise: turnAnswer, resolve: answerTurn } = Promise.withResolvers<unknown>();
    const wire = fakeWire((method) => (method === 'turn/start' ? turnAnswer : HANDSHAKE(method)));
    const emitted: StudioEvent[] = [];
    const { promise: prepared, resolve: finish } = Promise.withResolvers<void>();
    const session = new AppServerSession({
      cwd: mkdtempSync(join(scratch, 'slow-upgrade-cwd-')),
      codexRoot,
      captureRoot: mkdtempSync(join(scratch, 'slow-upgrade-capture-')),
      prepare: () => prepared,
      connect: wire.connect,
      onEvent: (event) => emitted.push(event),
      onState: () => undefined,
      onConnection: () => undefined,
    });
    cleanups.push(() => session.close());
    session.open();
    expect(session.prompt('Start on the hero')).toBe(true);
    expect(session.prompt('And the footer')).toBe(true);
    // Holds the direction only: `addressable()` arms a real timer, so no clock mock here can make
    // `STEER_ADDRESSABLE_MS` elapse during the install, and this cannot pin the window itself (ONL-2925).
    finish();
    await until(() => wire.sent.some((request) => request.method === 'turn/start'));
    answerTurn({ turn: { id: 'turn-1' } });
    await until(() =>
      wire.sent.some((request) => request.method === 'turn/steer') ||
      ofType(emitted, 'message.delivery').some((event) => event.outcome === 'refused'));
    expect(ofType(emitted, 'message.delivery').map((event) => event.outcome)).not.toContain('refused');
    expect(wire.sent.filter((request) => request.method === 'turn/steer')).toHaveLength(1);
    expect(ofType(emitted, 'session.error')).toHaveLength(0);
  });

  it('shows the saved conversation before a prompt typed while the runtime installs', async () => {
    const cwd = mkdtempSync(join(scratch, 'restore-order-cwd-'));
    rememberAppServerThread(cwd, 'thread-1');
    const wire = fakeWire(method => {
      if (method === 'thread/resume') return { thread: { id: 'thread-1' } };
      if (method === 'model/list') return { data: [{ id: 'gpt-5.5', isDefault: true }] };
      return HANDSHAKE(method);
    });
    const emitted: StudioEvent[] = [];
    const { promise: prepared, resolve: finish } = Promise.withResolvers<void>();
    const session = new AppServerSession({
      cwd,
      codexRoot,
      captureRoot: mkdtempSync(join(scratch, 'restore-order-capture-')),
      restoredEvents: savedConversation(cwd),
      prepare: () => prepared,
      connect: wire.connect,
      onEvent: (event) => emitted.push(event),
      onState: () => undefined,
      onConnection: () => undefined,
    });
    cleanups.push(() => session.close());
    session.open();
    expect(session.prompt('Keep this project working')).toBe(true);
    finish();
    await until(() => wire.sent.some((request) => request.method === 'turn/start'));
    const texts = foldSessionState(emitted).items.flatMap((item) => (item.kind === 'user' ? [item.text] : []));
    expect(texts).toEqual(['Make the hero two columns', 'Keep this project working']);
  });

  it('opens a restored conversation above its own session row, so the next save appends', () => {
    const cwd = mkdtempSync(join(scratch, 'restore-adopt-cwd-'));
    rememberAppServerThread(cwd, 'thread-1');
    const wire = fakeWire((method) => (method === 'thread/resume' ? { thread: { id: 'thread-1' } } : HANDSHAKE(method)));
    const emitted: StudioEvent[] = [];
    const saved = savedConversation(cwd);
    const session = new AppServerSession({
      cwd,
      codexRoot,
      captureRoot: mkdtempSync(join(scratch, 'restore-adopt-capture-')),
      restoredEvents: saved,
      connect: wire.connect,
      onEvent: (event) => emitted.push(event),
      onState: () => undefined,
      onConnection: () => undefined,
    });
    cleanups.push(() => session.close());
    session.open();
    // The saved rows are the session's leading rows, so the save that follows appends under them (ONL-3441).
    expect(session.storedRows).toBe(saved.length);
    expect(emitted.slice(0, saved.length).map((event) => event.type)).toEqual(saved.map((event) => event.type));
    expect(session.events.slice(saved.length).map((event) => event.type)).toEqual(['session.started', 'session.settings']);
  });

  it('keeps the saved conversation on screen when codex refuses to resume it, and says so', async () => {
    const cwd = mkdtempSync(join(scratch, 'refused-resume-cwd-'));
    const { emitted } = await refusedResume(cwd, 'thread-1', [...savedConversation(cwd), ...failedLastTurn(cwd)]);
    const state = foldSessionState(emitted);
    expect(state.items.flatMap((item) => (item.kind === 'user' ? [item.text] : []))).toEqual(['Make the hero two columns', 'Keep this project working']);
    // Through the fold, not the wire: a second error row under a turn that already failed is swallowed.
    expect(state.items.at(-1)).toMatchObject({ kind: 'boundary', message: t('chat.codex.cannotContinue') });
    expect(state.items.filter((item) => item.kind === 'boundary')).toHaveLength(1);
    // The refusal is routine, so it raises no agent error of its own.
    expect(ofType(emitted, 'session.error').map((event) => event.message)).toEqual([t('chat.codex.notRunning')]);
    // The greeting belongs to an empty chat; under the rows it would read as their continuation.
    expect(ofType(emitted, 'session.welcome')).toHaveLength(0);
  });

  it('tells a prompt typed during the install that it is the one starting the new conversation', async () => {
    const cwd = mkdtempSync(join(scratch, 'refused-after-prompt-cwd-'));
    const { emitted } = await refusedResume(cwd, 'thread-1', savedConversation(cwd), 'Keep this project working');
    const state = foldSessionState(emitted);
    // The prompt is above the row, because nothing knew the thread was gone when it was accepted.
    expect(state.items.map((item) => item.kind)).toEqual(['user', 'assistant-text', 'user', 'boundary']);
    expect(state.items.at(-1)).toMatchObject({ message: t('chat.codex.cannotContinueAfterPrompt') });
  });

  it('marks each conversation it loses, and marks a replayed loss once', async () => {
    const first = mkdtempSync(join(scratch, 'second-loss-cwd-'));
    const carried: StudioEvent[] = [
      ...savedConversation(first),
      { type: 'session.boundary', sessionId: 'a-earlier', cwd: first, eventId: 'e5', seq: 5, ts: 5, message: t('chat.codex.cannotContinue'), threadId: 'thread-1' },
      { type: 'message.user', sessionId: 'a-earlier', cwd: first, eventId: 'e6', seq: 6, ts: 6, turnId: 't2', messageId: 'm2', text: 'Now the footer' },
    ];
    const lostAgain = foldSessionState((await refusedResume(first, 'thread-2', carried)).emitted);
    expect(lostAgain.items.map((item) => item.kind)).toEqual(['user', 'assistant-text', 'boundary', 'user', 'boundary']);

    const again = mkdtempSync(join(scratch, 'replayed-loss-cwd-'));
    const replayed = foldSessionState((await refusedResume(again, 'thread-1', [
      ...savedConversation(again),
      { type: 'session.boundary', sessionId: 'a-earlier', cwd: again, eventId: 'e5', seq: 5, ts: 5, message: t('chat.codex.cannotContinue'), threadId: 'thread-1' },
    ])).emitted);
    expect(replayed.items.filter((item) => item.kind === 'boundary')).toHaveLength(1);
  });

  it('does not connect after the project closes while its runtime is downloading', async () => {
    const wire = fakeWire(HANDSHAKE);
    const emitted: StudioEvent[] = [];
    const connections: AgentConnection[] = [];
    const { promise: prepared, resolve: finish } = Promise.withResolvers<void>();
    const session = new AppServerSession({
      cwd: mkdtempSync(join(scratch, 'closed-upgrade-cwd-')),
      codexRoot,
      captureRoot: mkdtempSync(join(scratch, 'closed-upgrade-capture-')),
      prepare: () => prepared,
      connect: wire.connect,
      onEvent: (event) => emitted.push(event),
      onState: () => undefined,
      onConnection: (connection) => connections.push(connection),
    });
    session.open();
    expect(session.prompt('Continue after the update')).toBe(true);
    await session.close();
    const connectionsAtClose = connections.length;
    finish();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(wire.sent).toHaveLength(0);
    expect(ofType(emitted, 'session.error')).toHaveLength(0);
    expect(connections).toHaveLength(connectionsAtClose);
  });
});

async function runningTurn(steerAnswer: (params: unknown) => unknown, connections: AgentConnection[] = []) {
  const wire = fakeWire((method, params) =>
    method === 'turn/steer' ? steerAnswer(params) : HANDSHAKE(method),
  );
  const emitted: StudioEvent[] = [];
  const states: BackendState[] = [];
  const cwd = mkdtempSync(join(scratch, 'cwd-'));
  const session = new AppServerSession({
    cwd,
    codexRoot,
    captureRoot: mkdtempSync(join(scratch, 'capture-')),
    connect: wire.connect,
    onEvent: (event) => emitted.push(event),
    onState: (state) => states.push(state),
    onConnection: (connection) => connections.push(connection),
  });
  cleanups.push(() => session.close());
  session.open();
  await until(() => wire.sent.some((s) => s.method === 'thread/start'));

  expect(session.prompt('first')).toBe(true);
  await until(() => wire.sent.some((s) => s.method === 'turn/start'));
  wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
  expect(session.isStreaming).toBe(true);
  return { wire, emitted, states, session };
}

describe('the posture the codex thread opens with (ONL-2190)', () => {
  it('security marks the Codex project untrusted and turns off Onlook’s own entry before the server starts', async () => {
    const codexHome = mkdtempSync(join(scratch, 'codex-home-'));
    writeFileSync(join(codexHome, 'config.toml'), '[mcp_servers.onlook]\nurl = "http://127.0.0.1:52000/mcp"\n');
    resetUserEnvForTests(async () => ({ CODEX_HOME: codexHome }));
    cleanups.push(async () => resetUserEnvForTests());
    const wire = fakeWire(HANDSHAKE);
    const cwd = mkdtempSync(join(scratch, 'untrusted-project-'));
    let config: Record<string, string> | undefined;
    const session = new AppServerSession({
      cwd, codexRoot, captureRoot: scratch,
      connect: async (handlers, spawn) => {
        config = (await spawn()).config;
        return wire.connect(handlers);
      },
      onEvent: () => {}, onState: () => {}, onConnection: () => {},
    });
    cleanups.push(() => session.close());
    session.open();
    await until(() => wire.sent.some((entry) => entry.method === 'thread/start'));
    expect(config?.[`projects.${JSON.stringify(cwd)}.trust_level`]).toBe('"untrusted"');
    expect(config?.['mcp_servers.onlook']).toBe(ONLOOK_ENTRY_OFF);
  });
  it('gives captures Project ownership so cleanup finds them without a legacy thread id', async () => {
    const wire = fakeWire(HANDSHAKE);
    const cwd = mkdtempSync(join(scratch, 'capture-owner-'));
    const captureRoot = mkdtempSync(join(scratch, 'owned-capture-'));
    const session = new AppServerSession({
      cwd, codexRoot, captureRoot, connect: wire.connect,
      onEvent: () => {}, onState: () => {}, onConnection: () => {},
    });
    cleanups.push(() => session.close());
    session.open();
    await until(() => readCaptureFile(capturePath(captureRoot, 'thread-1')!).header !== undefined);
    expect(readCaptureFile(capturePath(captureRoot, 'thread-1')!).header?.projectKey).toBeDefined();
    expect(canClearProjectCaptures(captureRoot, cwd)).toBe(true);
    clearProjectCaptures(captureRoot, cwd);
    wire.frame({ method: 'account/updated', params: {} });
    expect(readCaptureFile(capturePath(captureRoot, 'thread-1')!).header).toBeUndefined();
  });
  it('declares all Sample tools and the single-document schema on a fresh conversation', async () => {
    const wire = fakeWire(HANDSHAKE);
    const session = new AppServerSession({
      cwd: mkdtempSync(join(scratch, 'fresh-artifact-tools-')),
      codexRoot,
      captureRoot: mkdtempSync(join(scratch, 'capture-artifacts-')),
      tools: inertToolSinks(),
      onEvent: () => {}, onState: () => {}, onConnection: () => {},
      connect: wire.connect,
    });
    cleanups.push(() => session.close());
    session.open();
    await until(() => wire.sent.some((request) => request.method === 'thread/start'));
    const params = wire.sent.find((request) => request.method === 'thread/start')?.params as {dynamicTools: {name: string; inputSchema: {properties: {pages?: {minItems: number; maxItems: number}}}}[]};
    const names = params.dynamicTools.map((tool) => tool.name);
    for (const name of ['create_sample', 'read_sample', 'set_sample', 'import_sample', 'place_sample', 'fork_sample']) expect(names).toContain(name);
    for (const name of ['create_sample', 'set_sample']) {
      expect(params.dynamicTools.find((tool) => tool.name === name)?.inputSchema.properties.pages).toMatchObject({minItems: 1, maxItems: 1});
    }
  });
  it('routes approvals to the user, on a fresh thread and on a resume', async () => {
    const { wire } = await runningTurn(() => ({ turnId: 'turn-1' }));
    const start = wire.sent.find((s) => s.method === 'thread/start');
    const params = start?.params as Record<string, unknown> | undefined;
    // Unset, codex resolves `auto_review` and a subagent answers instead of the user.
    expect(params?.approvalsReviewer).toBe('user');
    // `never` would make codex refuse every host tool with no request at all.
    expect(params?.approvalPolicy).toBe('on-request');
  });

  it('resumes a saved thread without returning its turns', async () => {
    const cwd = mkdtempSync(join(scratch, 'resume-cwd-'));
    rememberAppServerThread(cwd, 'saved-thread');
    const wire = fakeWire((method) => {
      if (method === 'thread/resume') return { thread: { id: 'saved-thread', turns: [] } };
      return HANDSHAKE(method);
    });
    const started = startingSession(wire, 'resume-without-turns', { cwd });
    await started.ready;
    expect(wire.sent.filter((request) => request.method === 'thread/resume')).toEqual([
      expect.objectContaining({ params: expect.objectContaining({ threadId: 'saved-thread', excludeTurns: true }) }),
    ]);
    expect(wire.sent.some((request) => request.method === 'thread/start')).toBe(false);
  });

  it('offers approve and deny only, with no always-allow to remember', async () => {
    const { wire, emitted } = await runningTurn(() => ({ turnId: 'turn-1' }));
    wire.ask('item/commandExecution/requestApproval', 'srv-1', {
      itemId: 'item-1',
      command: 'git push --force origin main',
      cwd: '/tmp/x',
      reason: 'network access required',
    });
    await until(() => emitted.some((e) => e.type === 'permission.requested'));
    const asked = emitted.find((e) => e.type === 'permission.requested');
    expect(asked?.options.map((o) => o.kind)).toEqual(['allow_once', 'reject_once']);
    expect(asked?.destructiveClass).toBe('force_push');
  });
});

describe('connector tool approvals (ONL-3087)', () => {
  const request = {
    threadId: 'thread-1',
    turnId: 'turn-1',
    serverName: 'codex_apps',
    mode: 'form',
    message: 'Allow Figma to import the selected designs?',
    requestedSchema: { type: 'object', properties: {} },
    _meta: {
      codex_approval_kind: 'mcp_tool_call',
      connector_name: 'Figma',
      tool_name: 'import_designs',
      tool_params: { fileKey: 'test-file' },
    },
  };

  for (const [optionId, action, status] of [
    ['allow_once', 'accept', 'completed'],
    ['reject_once', 'decline', 'denied'],
  ] as const) {
    test(`${optionId} answers the Figma request only after the user decides`, async () => {
      const { wire, emitted, session } = await runningTurn(() => ({ turnId: 'turn-1' }));
      wire.ask('mcpServer/elicitation/request', 0, request);
      expect(wire.answered).toEqual([]);
      const approval = emitted.find((event) => event.type === 'permission.requested');
      expect(approval).toBeDefined();
      if (approval === undefined) return;
      expect(approval.description).toBe(request.message);
      expect(approval.options.map((option) => option.kind)).toEqual(['allow_once', 'reject_once']);
      const folded = foldSessionState(emitted);
      expect(folded.awaitingApproval).toHaveLength(1);
      expect(folded.awaitingApproval[0]?.input).toMatchObject({ server: 'Figma', tool: 'import_designs', arguments: { fileKey: 'test-file' } });
      expect(session.respond(approval.requestId, 'allow_always')).toBe(false);
      expect(wire.answered).toEqual([]);
      expect(session.respond(approval.requestId, optionId)).toBe(true);
      expect(wire.answered).toEqual([{ id: 0, result: { action, content: null } }]);
      expect(foldSessionState(emitted).awaitingApproval).toHaveLength(0);
      expect(emitted.filter((event) => event.type === 'tool.end').find((event) => event.toolCallId === approval.toolCallId)?.status).toBe(status);
      expect(session.respond(approval.requestId, optionId)).toBe(false);
    });
  }

  test('simultaneous requests stay independent and Stop retires the remaining card', async () => {
    const { wire, emitted, session } = await runningTurn(() => ({ turnId: 'turn-1' }));
    wire.ask('mcpServer/elicitation/request', 1, request);
    wire.ask('mcpServer/elicitation/request', '1', request);
    const approvals = emitted.filter((event) => event.type === 'permission.requested');
    expect(approvals).toHaveLength(2);
    expect(new Set(approvals.map((event) => event.toolCallId)).size).toBe(2);
    session.respond(approvals[0]!.requestId, 'allow_once');
    expect(foldSessionState(emitted).awaitingApproval).toHaveLength(1);
    await session.interrupt();
    expect(foldSessionState(emitted).awaitingApproval).toHaveLength(0);
    expect(emitted.filter((event) => event.type === 'permission.resolved').map((event) => event.outcome)).toEqual(['allow_once', 'canceled']);
  });

  test('a reused wire id gets a fresh consent row with the new arguments', async () => {
    const { wire, emitted, session } = await runningTurn(() => ({ turnId: 'turn-1' }));
    wire.ask('mcpServer/elicitation/request', 1, request);
    const first = emitted.find((event) => event.type === 'permission.requested')!;
    session.respond(first.requestId, 'allow_once');
    wire.ask('mcpServer/elicitation/request', 1, { ...request, _meta: { ...request._meta, tool_params: { fileKey: 'new-file' } } });
    const current = foldSessionState(emitted).awaitingApproval;
    expect(current).toHaveLength(1);
    expect(current[0]?.toolCallId).not.toBe(first.toolCallId);
    expect(current[0]?.input).toMatchObject({ arguments: { fileKey: 'new-file' } });
  });
});

describe('a held codex approval reaches a terminal state (ONL-2190)', () => {
  async function held() {
    const made = await runningTurn(() => ({ turnId: 'turn-1' }));
    made.wire.ask('item/commandExecution/requestApproval', 'srv-1', {
      itemId: 'item-1',
      command: 'git push --force origin main',
      cwd: '/tmp/x',
      reason: 'network access required',
    });
    await until(() => made.emitted.some((e) => e.type === 'permission.requested'));
    return made;
  }

  it('an interrupt with a card open resolves it canceled', async () => {
    const { session, emitted } = await held();
    await session.interrupt();
    const resolved = emitted.find((e) => e.type === 'permission.resolved');
    expect(resolved?.outcome).toBe('canceled');
  });

  it('a close with a card open resolves it canceled, so a restored fold has nothing to answer', async () => {
    const { session, emitted } = await held();
    await session.close();
    const resolved = emitted.find((e) => e.type === 'permission.resolved');
    expect(resolved?.outcome).toBe('canceled');
    expect(foldSessionState(emitted).awaitingApproval).toHaveLength(0);
  });
});

describe('a prompt while a codex turn runs (ONL-2180)', () => {
  it('is accepted, sent as turn/steer against the running turn, and delivered at the next item', async () => {
    const { wire, emitted, states, session } = await runningTurn(() => ({ turnId: 'turn-1' }));

    expect(session.prompt('second')).toBe(true);
    const [, second] = ofType(emitted, 'message.user');
    expect(second?.delivery).toBe('steering');
    expect(second?.turnId).toBe(ofType(emitted, 'turn.started')[0]?.turnId);
    expect(ofType(emitted, 'turn.started')).toHaveLength(1);

    const steer = wire.sent.find((s) => s.method === 'turn/steer');
    expect(steer?.params).toEqual({
      threadId: 'thread-1',
      expectedTurnId: 'turn-1',
      input: [{ type: 'text', text: 'second' }],
    });
    expect(wire.sent.filter((s) => s.method === 'turn/start')).toHaveLength(1);

    await until(() => wire.sent.some((s) => s.method === 'turn/steer'));
    expect(ofType(emitted, 'message.delivery')).toEqual([]);
    wire.frame({
      method: 'item/started',
      params: { item: { type: 'agentMessage', id: 'item-2' } },
    });
    expect(ofType(emitted, 'message.delivery').map((d) => [d.messageId, d.outcome])).toEqual([
      [idOf(second), 'delivered'],
    ]);
    expect(session.midTurn).toBe('steer');
    expect(states.every((s) => s.midTurn === 'steer')).toBe(true);
    expect(ofType(emitted, 'session.error')).toEqual([]);
  });

  it('settles `refused`, says why from the catalog, and refuses the rest of that turn', async () => {
    const { wire, emitted, states, session } = await runningTurn(() => {
      throw new Error('turn/steer: activeTurnNotSteerable (review)');
    });

    expect(session.prompt('second')).toBe(true);
    const [, second] = ofType(emitted, 'message.user');
    await until(() => ofType(emitted, 'message.delivery').length > 0);

    expect(ofType(emitted, 'message.delivery').map((d) => [d.messageId, d.outcome])).toEqual([
      [idOf(second), 'refused'],
    ]);
    const [error] = ofType(emitted, 'session.error');
    expect(error?.code).toBe('unknown');
    expect(error?.message).toBe(t('chat.codex.midTurnRefused'));
    expect(session.midTurn).toBe('refuse');
    expect(states.at(-1)).toEqual({
      isStreaming: true,
      midTurn: 'refuse',
      needsAttention: false,
      turnWaitedMs: 0,
      isTurnLive: true,
    });

    expect(session.prompt('third')).toBe(false);
    expect(wire.sent.filter((s) => s.method === 'turn/steer')).toHaveLength(1);
    wire.frame({ method: 'item/started', params: { item: { type: 'agentMessage', id: 'item-3' } } });
    expect(ofType(emitted, 'message.delivery')).toHaveLength(1);

    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    expect(session.prompt('fourth')).toBe(true);
  });

  it('takes Studio’s own mid-turn prompt on the next turn after a refusal (ONL-2519)', async () => {
    let steers = 0;
    const { wire, emitted, session } = await runningTurn(() => {
      steers += 1;
      if (steers === 1) throw new Error('turn/steer: activeTurnNotSteerable (review)');
      return { turnId: 'turn-2' };
    });

    expect(session.prompt('second')).toBe(true);
    await until(() => session.midTurn === 'refuse');
    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    expect(session.isStreaming).toBe(false);

    expect(session.prompt('third')).toBe(true);
    await until(() => startsSent(wire) === 2);
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-2' } } });
    expect(session.isStreaming).toBe(true);
    expect(session.midTurn).toBe('steer');

    expect(session.prompt('the dev server is on 3000', [], undefined, 'studio')).toBe(true);
    await until(() => wire.sent.filter((s) => s.method === 'turn/steer').length === 2);
    expect(wire.sent.filter((s) => s.method === 'turn/steer').at(-1)?.params).toEqual({
      threadId: 'thread-1',
      expectedTurnId: 'turn-2',
      input: [{ type: 'text', text: 'the dev server is on 3000' }],
    });
    expect(startsSent(wire)).toBe(2);
    expect(ofType(emitted, 'message.user').map((u) => u.text)).toEqual([
      'first',
      'second',
      'third',
      'the dev server is on 3000',
    ]);
  });

  it('a steer refused after the turn ended is stale: no downgrade, no error, and the text runs as its own turn', async () => {
    const { wire, emitted, states, session } = await runningTurn(() => {
      throw new Error('turn/steer: no active turn');
    });

    expect(session.prompt('second')).toBe(true);
    const [, second] = ofType(emitted, 'message.user');
    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    expect(session.isStreaming).toBe(false);
    await until(() => wire.sent.filter((s) => s.method === 'turn/start').length === 2);

    const rerun = wire.sent.filter((s) => s.method === 'turn/start')[1];
    if (rerun === undefined) throw new Error('the text never ran as its own turn');
    expect((rerun.params as { input: unknown }).input).toEqual([{ type: 'text', text: 'second' }]);
    expect(ofType(emitted, 'message.delivery').map((d) => [d.messageId, d.outcome])).toEqual([
      [idOf(second), 'delivered'],
    ]);
    expect(ofType(emitted, 'session.error')).toEqual([]);
    expect(session.midTurn).toBe('steer');
    expect(states.every((s) => s.midTurn === 'steer')).toBe(true);
  });

  it('an accepted steer the turn ends without echoing settles `delivered` at the boundary, and the next turn speaks for nothing', async () => {
    const { wire, emitted, session } = await runningTurn(() => ({ turnId: 'turn-1' }));

    expect(session.prompt('second')).toBe(true);
    const [, second] = ofType(emitted, 'message.user');
    await until(() => wire.sent.some((s) => s.method === 'turn/steer'));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(ofType(emitted, 'message.delivery')).toEqual([]);

    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    expect(ofType(emitted, 'message.delivery').map((d) => [d.messageId, d.outcome])).toEqual([
      [idOf(second), 'delivered'],
    ]);

    expect(session.prompt('third')).toBe(true);
    await until(() => wire.sent.filter((s) => s.method === 'turn/start').length === 2);
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-2' } } });
    wire.frame({ method: 'item/started', params: { item: { type: 'agentMessage', id: 'item-9' } } });
    expect(ofType(emitted, 'message.delivery')).toHaveLength(1);
    expect(session.midTurn).toBe('steer');
  });

  it('carries no claim on a Studio-origin prompt, and still steers it', async () => {
    const { wire, emitted, session } = await runningTurn(() => ({ turnId: 'turn-1' }));

    expect(session.prompt('start the app', [], undefined, 'studio')).toBe(true);
    await until(() => wire.sent.some((s) => s.method === 'turn/steer'));
    const users = ofType(emitted, 'message.user');
    expect(users.map((u) => [u.origin, u.delivery])).toEqual([
      ['user', undefined],
      ['studio', undefined],
    ]);
    wire.frame({ method: 'item/started', params: { item: { type: 'agentMessage', id: 'item-2' } } });
    expect(ofType(emitted, 'message.delivery')).toEqual([]);
  });

  it('Stop and close settle the undelivered row `discarded`', async () => {
    const stopped = await runningTurn(() => ({ turnId: 'turn-1' }));
    expect(stopped.session.prompt('second')).toBe(true);
    const [, second] = ofType(stopped.emitted, 'message.user');
    await stopped.session.interrupt();
    expect(stopped.wire.sent.at(-1)).toEqual({
      method: 'turn/interrupt',
      params: { threadId: 'thread-1', turnId: 'turn-1' },
    });
    expect(ofType(stopped.emitted, 'message.delivery').map((d) => [d.messageId, d.outcome])).toEqual([
      [idOf(second), 'discarded'],
    ]);

    const closed = await runningTurn(() => ({ turnId: 'turn-1' }));
    expect(closed.session.prompt('second')).toBe(true);
    const [, closedSecond] = ofType(closed.emitted, 'message.user');
    await closed.session.close();
    expect(ofType(closed.emitted, 'message.delivery').map((d) => [d.messageId, d.outcome])).toEqual([
      [idOf(closedSecond), 'discarded'],
    ]);
  });
});

function deferred<T>() {
  let settle!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    settle = resolve;
  });
  return { promise, settle };
}

async function openedSession(
  answer: (method: string, params: unknown) => unknown = HANDSHAKE,
  extra: Partial<AppServerSessionOptions> = {},
) {
  const wire = fakeWire(answer);
  const emitted: StudioEvent[] = [];
  const states: BackendState[] = [];
  const session = new AppServerSession({
    cwd: mkdtempSync(join(scratch, 'cwd-')),
    codexRoot,
    captureRoot: mkdtempSync(join(scratch, 'capture-')),
    connect: wire.connect,
    onState: (state) => states.push(state),
    onConnection: () => undefined,
    ...extra,
    onEvent: (event) => {
      emitted.push(event);
      extra.onEvent?.(event);
    },
  });
  cleanups.push(() => session.close());
  session.open();
  await until(() => ofType(emitted, 'session.settings').some((event) => event.permissionModes !== undefined));
  return { wire, emitted, states, session };
}

async function liveSession(extra: Partial<AppServerSessionOptions> = {}) {
  let turnNumber = 0;
  const made = await openedSession((method) => method === 'turn/start'
    ? { turn: { id: `turn-${String(++turnNumber)}` } }
    : HANDSHAKE(method), extra);
  expect(made.session.prompt('first')).toBe(true);
  await until(() => startsSent(made.wire) === 1);
  made.wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
  expect(made.session.isTurnLive).toBe(true);
  return made;
}

const startsSent = (wire: { sent: Sent[] }): number =>
  wire.sent.filter((s) => s.method === 'turn/start').length;

const failedToStart = (emitted: StudioEvent[]) =>
  ofType(emitted, 'session.error').filter((row) => row.message === t('chat.codex.failedToStart'));

/** Opened without awaiting the handshake: these tests act while startup is still in flight. */
function startingSession(wire: { connect: AppServerSessionOptions['connect'] }, name: string, extra: Partial<AppServerSessionOptions> = {}) {
  const emitted: StudioEvent[] = [];
  const codes: string[] = [];
  const record: { ended?: SessionEndSummary } = {};
  const ready = Promise.withResolvers<void>();
  const session = new AppServerSession({
    cwd: mkdtempSync(join(scratch, `${name}-`)),
    codexRoot,
    captureRoot: mkdtempSync(join(scratch, `${name}-capture-`)),
    connect: wire.connect,
    ...extra,
    onEvent: (event) => {
      emitted.push(event);
      extra.onEvent?.(event);
      if (event.type === 'session.settings' && event.permissionModes !== undefined) ready.resolve();
    },
    onState: () => undefined,
    onConnection: () => undefined,
    onError: (code) => codes.push(code),
    onEnded: (summary) => { record.ended = summary; },
  });
  cleanups.push(() => session.close());
  session.open();
  return { session, emitted, codes, ready: ready.promise, get ended(): SessionEndSummary | undefined { return record.ended; } };
}

describe('unanswered Codex turns and user resumes', () => {
  it('transport exit discards a pending steer and its late refusal cannot rerun the prompt', async () => {
    let refuse: ((error: Error) => void) | undefined;
    const { wire, session, emitted } = await runningTurn(() => new Promise((_resolve, reject) => { refuse = reject; }));
    expect(session.prompt('pending steer')).toBe(true);
    await until(() => refuse !== undefined);
    const message = ofType(emitted, 'message.user').at(-1);
    wire.exit();
    expect(ofType(emitted, 'message.delivery')).toContainEqual(expect.objectContaining({
      messageId: idOf(message), outcome: 'discarded',
    }));
    expect([session.isStreaming, session.isTurnLive]).toEqual([false, false]);
    refuse?.(new Error('transport exited'));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(startsSent(wire)).toBe(1);
  });

  it('a crash leaves a steer codex already took reading delivered, not discarded', async () => {
    const { wire, session, emitted } = await runningTurn(() => ({}));
    expect(session.prompt('also make it blue')).toBe(true);
    const steer = idOf(ofType(emitted, 'message.user').at(-1));
    await until(() => wire.sent.some((s) => s.method === 'turn/steer'));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    wire.exit();

    expect(ofType(emitted, 'message.delivery').filter((row) => row.messageId === steer))
      .toEqual([expect.objectContaining({ messageId: steer, outcome: 'delivered' })]);
  });

  it('late frames after close cannot append events or revive work', async () => {
    const { wire, session, emitted } = await openedSession();
    session.prompt('first');
    await until(() => startsSent(wire) === 1);
    await session.close();
    const count = emitted.length;
    wire.frame({ method: 'turn/started', params: { turn: { id: 'late' } } });
    wire.frame({ method: 'thread/status/changed', params: { threadId: 'thread-1', status: { type: 'active' } } });
    wire.frame({ method: 'turn/completed', params: { turn: { id: 'late', status: 'completed' } } });
    wire.ask('item/commandExecution/requestApproval', 'late-approval', { itemId: 'late-tool', command: 'ls' });
    wire.ask('item/tool/requestUserInput', 'late-question', { itemId: 'late-question', questions: [] });
    wire.ask('item/tool/call', 'late-call', { callId: 'late-call', tool: 'read_file', arguments: {} });
    expect(emitted).toHaveLength(count);
    expect(session.needsAttention).toBe(false);
    expect([session.isStreaming, session.isTurnLive]).toEqual([false, false]);
  });

  it.each([['idle', false], ['with a prompt typed', true]] as const)(
    'an app-server that dies during startup reports the failure once, %s',
    async (_label, typed) => {
      const wire = fakeWire(HANDSHAKE, (method) => method === 'thread/start');
      const startup = startingSession(wire, 'startup-exit');
      const { session, emitted } = startup;
      await until(() => wire.sent.some((sent) => sent.method === 'thread/start'));
      let message: string | undefined;
      if (typed) {
        expect(session.prompt('pending startup')).toBe(true);
        message = idOf(ofType(emitted, 'message.user').at(-1));
      }
      wire.exit();
      await until(() => failedToStart(emitted).length > 0);
      expect(failedToStart(emitted)).toEqual([expect.objectContaining({ code: 'spawn_failed' })]);
      expect(startup.codes).toContain('spawn_failed');
      // Nothing reached the dead child, and the typed prompt reads undelivered rather than sent.
      expect(startsSent(wire)).toBe(0);
      if (message !== undefined) {
        expect(ofType(emitted, 'message.delivery'))
          .toContainEqual(expect.objectContaining({ messageId: message, outcome: 'discarded' }));
      }
      expect([session.isStreaming, session.isTurnLive]).toEqual([false, false]);
      await session.close();
      expect(startup.ended?.reason).toBe('error');
    },
  );

  it('a close during startup is a teardown, not a startup failure', async () => {
    const wire = fakeWire(HANDSHAKE, (method) => method === 'thread/start');
    const startup = startingSession(wire, 'startup-close');
    await until(() => wire.sent.some((sent) => sent.method === 'thread/start'));
    await startup.session.close();
    wire.exit();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(failedToStart(startup.emitted)).toEqual([]);
    expect(startup.codes).toEqual([]);
    expect(startup.ended?.reason).toBe('completed');
  });

  it('a crash mid-turn raises no failed-turn notification, in any tab', async () => {
    const delivered: StudioEvent[] = [];
    const emitted: StudioEvent[] = [];
    const notifications = new TurnNotifications((event) => delivered.push(event));
    let host: AppServerSession | undefined;
    const { wire, session } = await openedSession(HANDSHAKE, {
      onEvent: (event) => { emitted.push(event); notifications.observe(event, host); },
      onState: (state) => { if (host !== undefined) notifications.update(host, state); },
    });
    host = session;
    session.prompt('first');
    await until(() => startsSent(wire) === 1);
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
    wire.exit();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    // The crash row and Retry are the surface; a background tab must not also be told the turn failed.
    expect(delivered.filter((event) => event.type === 'turn.ended')).toEqual([]);
    // `isError` is what tells project setup an agent failure from a missing app (ONL-3343).
    expect(emitted).toContainEqual(expect.objectContaining({ type: 'turn.ended', stopReason: 'provider_error', isError: true }));
  });

  it('a prompt sent after the transport exited is refused out loud, not in silence', async () => {
    const { wire, session, emitted } = await openedSession();
    wire.exit();
    await until(() => ofType(emitted, 'session.settings').some((row) => row.connectors?.unavailable === true));
    const before = ofType(emitted, 'session.error').length;
    // The host restarts a stale session first; when that bails the dead one still answers the user.
    expect(session.prompt('are you still there')).toBe(true);
    await until(() => ofType(emitted, 'session.error').length > before);
    expect(ofType(emitted, 'session.error').at(-1)?.message).toContain('app-server has exited');
  });

  it('an interrupt during teardown stays pending until its interrupted turn completes', async () => {
    let interrupt: Promise<void> | undefined;
    let interruptOnTeardown = false;
    const published: BackendState[] = [];
    const { wire, session } = await openedSession(HANDSHAKE, {
      onState: (state) => {
        published.push(state);
        if (!interruptOnTeardown || !state.turnEnding) return;
        interruptOnTeardown = false;
        interrupt = session.interrupt();
      },
    });
    session.prompt('first');
    await until(() => startsSent(wire) === 1);
    await wire.ask('item/commandExecution/requestApproval', 'approval-teardown', { itemId: 'tool-teardown', command: 'ls' });
    const beforeTeardown = published.length;
    interruptOnTeardown = true;
    await session.interrupt();
    await interrupt;
    expect(interrupt).toBeDefined();
    expect(session.isTurnLive).toBe(true);
    const interrupts = wire.sent.filter((sent) => sent.method === 'turn/interrupt').length;
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
    await until(() => wire.sent.filter((sent) => sent.method === 'turn/interrupt').length > interrupts);
    expect(wire.sent.filter((sent) => sent.method === 'turn/interrupt').at(-1)?.params)
      .toEqual({ threadId: 'thread-1', turnId: 'turn-1' });
    expect(published.slice(beforeTeardown).filter((state) => state.isStreaming && !state.needsAttention)
      .every((state) => state.turnEnding)).toBe(true);
    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'interrupted' } } });
    expect([session.isStreaming, session.isTurnLive]).toEqual([false, false]);
  });

  it('ends a crashed Codex turn once without reporting a later phantom stall', async () => {
    for (const hadStall of [false, true]) {
      const turns: TurnSummary[] = [];
      const stalls: string[] = [];
      const { session, wire, emitted } = await openedSession(HANDSHAKE, {
        onTurnStalled: (turnId) => stalls.push(turnId),
        onTurnEnded: (summary) => turns.push(summary),
      });
      jest.useFakeTimers();
      session.prompt('first');
      for (let tick = 0; tick < 4; tick += 1) await new Promise<void>((resolve) => setImmediate(resolve));
      wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
      if (hadStall) jest.advanceTimersByTime(120_000);
      wire.exit();
      expect(turns).toHaveLength(1);
      expect(turns[0]).toMatchObject({ stopReason: 'provider_error', hadProviderStall: hadStall });
      expect(ofType(emitted, 'turn.ended')).toHaveLength(1);
      expect(ofType(emitted, 'turn.ended')[0]).toMatchObject({ isError: true });
      jest.advanceTimersByTime(240_000);
      expect(stalls).toHaveLength(hadStall ? 1 : 0);
      jest.useRealTimers();
      await session.close();
      expect(turns).toHaveLength(1);
    }
  });

  it('ends a locally accepted turn as error when Codex refuses to start it', async () => {
    const turns: TurnSummary[] = [];
    const { session, emitted } = await openedSession((method) => {
      if (method === 'turn/start') throw new Error('refused');
      return HANDSHAKE(method);
    }, { onTurnEnded: (summary) => turns.push(summary) });
    session.prompt('first');
    await until(() => turns.length === 1);
    expect(turns[0]).toMatchObject({ turnId: 't1', stopReason: 'error', hadProviderStall: false });
    expect(emitted.filter((row) => row.type === 'turn.ended')).toHaveLength(1);
    await session.close();
    expect(turns).toHaveLength(1);
  });

  it('records a turn before Codex answers and keeps the same id when its start notification arrives', async () => {
    const starts: string[] = [];
    const turns: TurnSummary[] = [];
    const { session, wire, emitted } = await openedSession(HANDSHAKE, {
      onTurnStarted: (turnId, origin) => starts.push(`${turnId}:${origin}`),
      onTurnEnded: (summary) => turns.push(summary),
    });
    session.prompt('continue', [], undefined, 'user', { origin: 'studio' });
    expect(starts).toEqual(['t1:user']);
    expect(emitted.filter((row) => row.type === 'message.user').at(-1)).toMatchObject({ origin: 'studio', turnId: 't1' });
    await until(() => startsSent(wire) === 1);
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
    expect(starts).toEqual(['t1:user']);
    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ turnId: 't1', origin: 'user' });
  });
});

describe('the live-turn fact the codex session publishes (ONL-2294)', () => {
  for (const origin of ['user', 'studio'] as const) for (const next of ['idle', 'continuation'] as const) {
    it(`retains ${origin} skill input when a continuation gap resolves to ${next} (ONL-2596)`, async () => {
      const cwd = mkdtempSync(join(scratch, 'gap-skills-'));
      const skill = { name: 'brand', description: 'Use the palette', path: join(cwd, '.agents/skills/brand/SKILL.md'), enabled: true };
      const summaries: TurnSummary[] = [];
      let starts = 0;
      const { wire, session, emitted } = await openedSession(method => {
        if (method === 'skills/list') return { data: [{ cwd, skills: [skill], errors: [] }] };
        if (method === 'turn/start') return { turn: { id: `turn-${++starts}` } };
        return HANDSHAKE(method);
      }, { cwd, onTurnEnded: summary => summaries.push(summary) });
      await until(() => foldSessionState(emitted).skills?.length === 1);
      session.prompt('first');
      await until(() => startsSent(wire) === 1);
      wire.frame({ method: 'thread/status/changed', params: { threadId: 'thread-1', status: { type: 'active', activeFlags: [] } } });
      wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
      wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
      expect(session.prompt('Use brand in the header', [{ kind: 'skill', name: 'brand', description: skill.description, agent: 'codex', path: skill.path }], 'Keep the footer quiet', origin)).toBe(true);
      if (next === 'idle') wire.frame({ method: 'thread/status/changed', params: { threadId: 'thread-1', status: { type: 'idle' } } });
      else wire.frame({ method: 'turn/started', params: { turn: { id: 'continuation-1' } } });
      const method = next === 'idle' ? 'turn/start' : 'turn/steer';
      await until(() => next === 'idle' ? startsSent(wire) === 2 : wire.sent.some(frame => frame.method === method));
      const input = (wire.sent.filter(frame => frame.method === method).at(-1)!.params as { input: unknown[] }).input;
      expect(input).toContainEqual({ type: 'skill', name: 'brand', path: skill.path });
      expect(JSON.stringify(input)).toContain('Use brand in the header');
      expect(JSON.stringify(input)).toContain('Keep the footer quiet');
      expect(ofType(emitted, 'session.error')).toHaveLength(0);
      if (next === 'idle') {
        wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-2' } } });
        wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-2', status: 'completed' } } });
        await until(() => !session.isStreaming);
        expect(summaries.map(summary => summary.origin)).toEqual(['user', origin]);
      }
    });
  }

  it('holds a prompt in the continuation gap and steers the next turn (ONL-2596)', async () => {
    const { wire, session, emitted } = await openedSession();
    session.prompt('first');
    await until(() => startsSent(wire) === 1);
    wire.frame({ method: 'thread/status/changed', params: { threadId: 'thread-1', status: { type: 'active', activeFlags: [] } } });
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    expect(session.prompt('adjust the spacing')).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ofType(emitted, 'message.delivery')).toHaveLength(0);
    expect(session.midTurn).toBe('steer');
    wire.frame({ method: 'turn/started', params: { turn: { id: 'continuation-1' } } });
    await until(() => wire.sent.some(frame => frame.method === 'turn/steer'));
    expect(wire.sent.find(frame => frame.method === 'turn/steer')?.params).toMatchObject({ expectedTurnId: 'continuation-1' });
    expect(startsSent(wire)).toBe(1);
    expect(ofType(emitted, 'session.error')).toHaveLength(0);
  });

  it('starts a queued gap prompt as a fresh turn if the thread becomes idle (ONL-2596)', async () => {
    const { wire, session, emitted, states } = await openedSession();
    session.prompt('first');
    await until(() => startsSent(wire) === 1);
    wire.frame({ method: 'thread/status/changed', params: { threadId: 'thread-1', status: { type: 'active', activeFlags: [] } } });
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    expect(session.prompt('adjust the spacing')).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ofType(emitted, 'message.delivery')).toHaveLength(0);
    wire.frame({ method: 'thread/status/changed', params: { threadId: 'thread-1', status: { type: 'idle' } } });
    await until(() => startsSent(wire) === 2);
    expect(ofType(emitted, 'message.delivery').map(event => event.outcome)).toEqual(['delivered']);
    expect(ofType(emitted, 'session.error')).toHaveLength(0);
    expect(states.filter(state => !state.isStreaming)).toHaveLength(0);
  });

  it('retries a stale steer against the continuation instead of refusing it (ONL-2596)', async () => {
    let rejectSteer: ((error: Error) => void) | undefined;
    let attempts = 0;
    const { wire, emitted, session } = await runningTurn(() => {
      attempts += 1;
      if (attempts > 1) return { turnId: 'continuation-1' };
      return new Promise((_resolve, reject) => { rejectSteer = reject; });
    });
    wire.frame({ method: 'thread/status/changed', params: { threadId: 'thread-1', status: { type: 'active', activeFlags: [] } } });
    expect(session.prompt('adjust the spacing')).toBe(true);
    await until(() => rejectSteer !== undefined);
    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    rejectSteer?.(new Error('turn/steer: no active turn'));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ofType(emitted, 'message.delivery')).toHaveLength(0);
    wire.frame({ method: 'turn/started', params: { turn: { id: 'continuation-1' } } });
    await until(() => attempts === 2);
    expect(wire.sent.filter(frame => frame.method === 'turn/steer').at(-1)?.params).toMatchObject({ expectedTurnId: 'continuation-1' });
    expect(startsSent(wire)).toBe(1);
    expect(ofType(emitted, 'session.error')).toHaveLength(0);
  });

  it('keeps both gap prompts when idle opens a replacement turn (ONL-2596)', async () => {
    let starts = 0;
    const { wire, session, emitted, states } = await openedSession((method) => {
      if (method === 'turn/start') return { turn: { id: `turn-${++starts}` } };
      return HANDSHAKE(method);
    });
    session.prompt('first');
    await until(() => startsSent(wire) === 1);
    wire.frame({ method: 'thread/status/changed', params: { threadId: 'thread-1', status: { type: 'active', activeFlags: [] } } });
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    session.prompt('adjust spacing');
    session.prompt('and color');
    wire.frame({ method: 'thread/status/changed', params: { threadId: 'thread-1', status: { type: 'idle' } } });
    await until(() => wire.sent.some(frame => frame.method === 'turn/steer'));
    expect(startsSent(wire)).toBe(2);
    expect(wire.sent.find(frame => frame.method === 'turn/steer')?.params).toMatchObject({ expectedTurnId: 'turn-2' });
    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-2', status: 'completed' } } });
    await until(() => ofType(emitted, 'message.delivery').length === 2);
    expect(ofType(emitted, 'message.delivery').map(event => event.outcome)).toEqual(['delivered', 'delivered']);
    expect(ofType(emitted, 'session.error')).toHaveLength(0);
    expect(session.midTurn).toBe('steer');
    expect(states.filter(state => !state.isStreaming)).toHaveLength(1);
  });

  it.each(['user', 'studio'] as const)('does not restart a stopped %s prompt after a delayed steer rejection (ONL-2596)', async origin => {
    let rejectSteer: ((error: Error) => void) | undefined;
    const { wire, session, emitted } = await runningTurn(() => new Promise((_resolve, reject) => { rejectSteer = reject; }));
    expect(session.prompt('adjust the spacing', [], undefined, origin)).toBe(true);
    await until(() => rejectSteer !== undefined);
    await session.interrupt();
    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'interrupted' } } });
    rejectSteer?.(new Error('turn/steer: no active turn'));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(startsSent(wire)).toBe(1);
    expect(session.isStreaming).toBe(false);
    expect(ofType(emitted, 'session.error')).toHaveLength(0);
    expect(ofType(emitted, 'message.delivery').map(event => event.outcome)).toEqual(origin === 'user' ? ['discarded'] : []);
  });

  it('starts a Studio gap prompt as a fresh Studio turn when the thread becomes idle (ONL-2596)', async () => {
    const summaries: TurnSummary[] = [];
    let starts = 0;
    const { wire, session, emitted } = await openedSession(method => {
      if (method === 'turn/start') return { turn: { id: `turn-${++starts}` } };
      return HANDSHAKE(method);
    }, { onTurnEnded: summary => summaries.push(summary) });
    session.prompt('first');
    await until(() => startsSent(wire) === 1);
    wire.frame({ method: 'thread/status/changed', params: { threadId: 'thread-1', status: { type: 'active', activeFlags: [] } } });
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    expect(session.prompt('server started', [], undefined, 'studio')).toBe(true);
    wire.frame({ method: 'thread/status/changed', params: { threadId: 'thread-1', status: { type: 'idle' } } });
    await until(() => startsSent(wire) === 2);
    expect(session.isStreaming).toBe(true);
    expect(wire.sent.filter(frame => frame.method === 'turn/start').at(-1)?.params).toMatchObject({ input: [{ type: 'text', text: 'server started' }] });
    expect(ofType(emitted, 'message.delivery')).toHaveLength(0);
    expect(ofType(emitted, 'session.error')).toHaveLength(0);
    expect(session.midTurn).toBe('steer');
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-2' } } });
    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-2', status: 'completed' } } });
    await until(() => !session.isStreaming);
    expect(summaries.map(summary => summary.origin)).toEqual(['user', 'studio']);
  });

  it('does not call a waiting gap prompt delivered before its steer reaches the wire (ONL-2596)', async () => {
    const { wire, session, emitted } = await openedSession();
    session.prompt('first');
    await until(() => startsSent(wire) === 1);
    wire.frame({ method: 'thread/status/changed', params: { threadId: 'thread-1', status: { type: 'active', activeFlags: [] } } });
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    session.prompt('adjust spacing');
    wire.frame({ method: 'turn/started', params: { turn: { id: 'continuation-1' } } });
    wire.frame({ method: 'item/started', params: { item: { type: 'agentMessage', id: 'before-steer' } } });
    expect(ofType(emitted, 'message.delivery')).toHaveLength(0);
    await until(() => wire.sent.some(frame => frame.method === 'turn/steer'));
    wire.frame({ method: 'item/started', params: { item: { type: 'agentMessage', id: 'after-steer' } } });
    expect(ofType(emitted, 'message.delivery').map(event => event.outcome)).toEqual(['delivered']);
  });

  for (const action of ['interrupt', 'close'] as const) {
    it(`${action} discards a prompt waiting in the continuation gap (ONL-2596)`, async () => {
      const { wire, session, emitted } = await openedSession();
      session.prompt('first');
      await until(() => startsSent(wire) === 1);
      wire.frame({ method: 'thread/status/changed', params: { threadId: 'thread-1', status: { type: 'active', activeFlags: [] } } });
      wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
      wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
      session.prompt('adjust the spacing');
      await session[action]();
      wire.frame({ method: 'turn/started', params: { turn: { id: 'continuation-1' } } });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(ofType(emitted, 'message.delivery').map(event => event.outcome)).toEqual(['discarded']);
      expect(wire.sent.filter(frame => frame.method === 'turn/steer')).toHaveLength(0);
      expect(startsSent(wire)).toBe(1);
      expect(ofType(emitted, 'session.error')).toHaveLength(0);
    });
  }

  it('keeps Working across a completed turn while its thread remains active (ONL-2596)', async () => {
    const { wire, session, states } = await openedSession();
    session.prompt('first');
    await until(() => startsSent(wire) === 1);
    wire.frame({ method: 'thread/status/changed', params: { threadId: 'thread-1', status: { type: 'active', activeFlags: [] } } });
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    expect(session.isStreaming).toBe(true);
    expect(session.isTurnLive).toBe(true);
    expect(states.filter(state => !state.isStreaming)).toHaveLength(0);
    wire.frame({ method: 'turn/started', params: { turn: { id: 'continuation-1' } } });
    wire.frame({ method: 'turn/completed', params: { turn: { id: 'continuation-1', status: 'completed' } } });
    expect(session.isStreaming).toBe(true);
    wire.frame({ method: 'thread/status/changed', params: { threadId: 'thread-1', status: { type: 'idle' } } });
    expect(session.isStreaming).toBe(false);
    expect(session.isTurnLive).toBe(false);
    expect(states.filter(state => !state.isStreaming)).toHaveLength(1);
    expect(startsSent(wire)).toBe(1);
  });

  it('counts an unsolicited turn even without thread status notifications (ONL-2596)', async () => {
    const { wire, session } = await openedSession();
    wire.frame({ method: 'turn/started', params: { turn: { id: 'continuation-1' } } });
    expect(session.isTurnLive).toBe(true);
    expect(session.isStreaming).toBe(true);
    wire.frame({ method: 'turn/completed', params: { turn: { id: 'continuation-1', status: 'completed' } } });
    expect(session.isTurnLive).toBe(false);
    expect(session.isStreaming).toBe(false);
  });

  it('applies Stop in the gap to the next continuation turn (ONL-2596)', async () => {
    const { wire, session } = await openedSession();
    session.prompt('first');
    await until(() => startsSent(wire) === 1);
    wire.frame({ method: 'thread/status/changed', params: { threadId: 'thread-1', status: { type: 'active', activeFlags: [] } } });
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    await session.interrupt();
    wire.frame({ method: 'turn/started', params: { turn: { id: 'continuation-1' } } });
    await until(() => wire.sent.some(frame => frame.method === 'turn/interrupt'));
    expect(wire.sent.find(frame => frame.method === 'turn/interrupt')?.params).toEqual({ threadId: 'thread-1', turnId: 'continuation-1' });
    wire.frame({ method: 'turn/completed', params: { turn: { id: 'continuation-1', status: 'interrupted' } } });
    expect(session.isStreaming).toBe(false);
  });

  it('ignores another thread’s status and settles an interrupted active thread (ONL-2596)', async () => {
    const { wire, session } = await openedSession();
    session.prompt('first');
    await until(() => startsSent(wire) === 1);
    wire.frame({ method: 'thread/status/changed', params: { threadId: 'thread-1', status: { type: 'active', activeFlags: [] } } });
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
    wire.frame({ method: 'thread/status/changed', params: { threadId: 'other-thread', status: { type: 'idle' } } });
    expect(session.isStreaming).toBe(true);
    await session.interrupt();
    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'interrupted' } } });
    expect(session.isStreaming).toBe(false);
    expect(session.isTurnLive).toBe(false);
  });

  it('keeps the main turn live when other threads complete first', async () => {
    const { wire, session, emitted, states } = await openedSession();
    expect(session.prompt('first')).toBe(true);
    await until(() => startsSent(wire) === 1);
    wire.frame({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: 'turn-1' } } });

    for (const threadId of ['worker-a', 'worker-b']) {
      wire.frame({ method: 'turn/completed', params: { threadId, turn: { id: `turn-${threadId}`, status: 'completed' } } });
      expect(session.isTurnLive).toBe(true);
      expect(session.isStreaming).toBe(true);
      expect(states.at(-1)?.isTurnLive).toBe(true);
      expect(ofType(emitted, 'turn.ended')).toHaveLength(0);
    }

    wire.frame({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } } });
    expect(session.isTurnLive).toBe(false);
    expect(ofType(emitted, 'turn.ended')).toHaveLength(1);
  });

  it('interrupts the main turn even after another thread starts', async () => {
    const { wire, session, emitted } = await openedSession();
    expect(session.prompt('first')).toBe(true);
    await until(() => startsSent(wire) === 1);
    wire.frame({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: 'turn-1' } } });
    wire.frame({ method: 'turn/started', params: { threadId: 'worker-a', turn: { id: 'turn-worker-a' } } });
    expect(ofType(emitted, 'turn.started')).toHaveLength(1);

    await session.interrupt();
    expect(wire.sent.find((frame) => frame.method === 'turn/interrupt')?.params).toEqual({ threadId: 'thread-1', turnId: 'turn-1' });
    wire.frame({ method: 'turn/completed', params: { threadId: 'worker-a', turn: { id: 'turn-worker-a', status: 'interrupted' } } });
    expect(session.isTurnLive).toBe(true);
    expect(ofType(emitted, 'turn.ended')).toHaveLength(0);

    wire.frame({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'interrupted' } } });
    wire.frame({ method: 'turn/completed', params: { threadId: 'worker-b', turn: { id: 'turn-worker-b', status: 'completed' } } });
    expect(session.isTurnLive).toBe(false);
    expect(ofType(emitted, 'turn.ended')).toHaveLength(1);
  });

  it('rises on the accept, before codex has named the turn, and falls at turn/completed', async () => {
    const { wire, session, states } = await openedSession();
    expect(session.isTurnLive).toBe(false);

    expect(session.prompt('first')).toBe(true);
    await until(() => wire.sent.some((s) => s.method === 'turn/start'));
    expect(session.isTurnLive).toBe(true);
    expect(states.at(-1)?.isTurnLive).toBe(true);

    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    expect(session.isTurnLive).toBe(false);
    expect(states.at(-1)?.isTurnLive).toBe(false);
  });

  it('falls before the `turn.ended` row is pushed, which is the opposite of Claude', async () => {
    const order: string[] = [];
    const { wire, session } = await openedSession(HANDSHAKE, {
      onEvent: (event) => order.push(`event:${event.type}`),
      onState: (state) => order.push(`live:${String(state.isTurnLive)}`),
    });
    expect(session.prompt('first')).toBe(true);
    await until(() => wire.sent.some((s) => s.method === 'turn/start'));
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });

    expect(order.lastIndexOf('live:false')).toBeLessThan(order.lastIndexOf('event:turn.ended'));
  });

  it('names a crash mid-turn and asks the host to restart, without reporting an error code', async () => {
    let exited = 0;
    const codes: string[] = [];
    const { wire, session, emitted } = await openedSession(HANDSHAKE, { onExited: () => (exited += 1), onError: (code) => codes.push(code) });
    expect(session.prompt('first')).toBe(true);
    await until(() => wire.sent.some((s) => s.method === 'turn/start'));
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
    wire.exit();
    expect(emitted.filter((event) => event.type === 'session.error').map((event) => event.type === 'session.error' && event.code)).toEqual(['spawn_failed']);
    expect([exited, codes]).toEqual([1, []]);
  });

  it('an idle exit restarts quietly, and an exit after close says nothing', async () => {
    let exited = 0;
    const idle = await openedSession(HANDSHAKE, { onExited: () => (exited += 1) });
    idle.wire.exit();
    expect([exited, idle.emitted.some((event) => event.type === 'session.error')]).toEqual([1, false]);

    const closed = await openedSession(HANDSHAKE, { onExited: () => (exited += 1) });
    await closed.session.close();
    closed.wire.exit();
    expect([exited, closed.emitted.some((event) => event.type === 'session.error')]).toEqual([1, false]);
  });

  it('falls when the child exits with a turn still owed', async () => {
    const { wire, session } = await openedSession();
    expect(session.prompt('first')).toBe(true);
    await until(() => wire.sent.some((s) => s.method === 'turn/start'));

    wire.exit();
    expect(session.isTurnLive).toBe(false);
  });

  for (const termination of ['systemError', 'notLoaded', 'exit'] as const) {
    it(`marks ${termination} after a primitive completion as abnormal settlement`, async () => {
      const { wire, session, states } = await openedSession();
      expect(session.prompt('first')).toBe(true);
      await until(() => wire.sent.some((sent) => sent.method === 'turn/start'));
      wire.frame({ method: 'thread/status/changed', params: { threadId: 'thread-1', status: { type: 'active' } } });
      wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
      wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
      expect(session.isTurnLive).toBe(true);
      if (termination === 'exit') wire.exit();
      else wire.frame({ method: 'thread/status/changed', params: { threadId: 'thread-1', status: { type: termination } } });
      expect(states.at(-1)).toMatchObject({ isTurnLive: false, isStreaming: false, turnEnding: true });
    });
  }

  it('does not mark a synchronously released prompt as abnormal settlement', async () => {
    const states: BackendState[] = [];
    let release: (() => void) | undefined;
    const { wire, session } = await openedSession(HANDSHAKE, {
      onState: (state) => {
        states.push(state);
        if (!state.isTurnLive && state.turnEnding && release !== undefined) {
          const prompt = release;
          release = undefined;
          prompt();
        }
      },
    });
    session.prompt('first');
    await until(() => wire.sent.some((sent) => sent.method === 'turn/start'));
    wire.frame({ method: 'thread/status/changed', params: { threadId: 'thread-1', status: { type: 'active' } } });
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    release = () => { expect(session.prompt('released')).toBe(true); };
    wire.frame({ method: 'thread/status/changed', params: { threadId: 'thread-1', status: { type: 'systemError' } } });
    expect(states.at(-1)).toMatchObject({ isTurnLive: true, isStreaming: true });
    expect(states.at(-1)?.turnEnding).toBeUndefined();
  });
});

describe('the working row leaves Done when the prompt is accepted (ONL-2383)', () => {
  it('reports streaming on accept, before codex has said anything at all', async () => {
    const { session, states } = await openedSession();

    expect(session.prompt('first')).toBe(true);
    expect(session.isStreaming).toBe(true);
    expect(states.at(-1)).toEqual({
      isStreaming: true,
      midTurn: 'steer',
      needsAttention: false,
      turnWaitedMs: 0,
      isTurnLive: true,
    });
  });

  it('the inbound turn/started adds no second report — the dedupe holds', async () => {
    const { wire, session, states } = await openedSession();

    expect(session.prompt('first')).toBe(true);
    await until(() => startsSent(wire) === 1);
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });

    expect(states.filter((s) => s.isStreaming)).toHaveLength(1);
    expect(session.isStreaming).toBe(true);
  });

  it('settles once at turn/completed, and the next prompt raises Working again', async () => {
    const { wire, session, states } = await openedSession();

    expect(session.prompt('first')).toBe(true);
    await until(() => startsSent(wire) === 1);
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });

    expect(session.isStreaming).toBe(false);
    expect(states.filter((s) => !s.isStreaming)).toHaveLength(1);

    expect(session.prompt('second')).toBe(true);
    expect(session.isStreaming).toBe(true);
    await until(() => startsSent(wire) === 2);
  });

  it('a prompt sent before the turn is addressable steers it — never a second turn/start', async () => {
    const gate = deferred<unknown>();
    const { wire, emitted, session } = await openedSession((method) =>
      method === 'turn/start' ? gate.promise : HANDSHAKE(method),
    );

    expect(session.prompt('first')).toBe(true);
    await until(() => startsSent(wire) === 1);
    expect(session.prompt('second')).toBe(true);

    gate.settle({ turn: { id: 'turn-1' } });
    await until(() => wire.sent.some((s) => s.method === 'turn/steer'));

    expect(wire.sent.find((s) => s.method === 'turn/steer')?.params).toEqual({
      threadId: 'thread-1',
      expectedTurnId: 'turn-1',
      input: [{ type: 'text', text: 'second' }],
    });
    expect(startsSent(wire)).toBe(1);
    expect(ofType(emitted, 'session.error')).toEqual([]);
    expect(session.midTurn).toBe('steer');
  });

  it('a prompt waits for the replacement turn after a late refused steer', async () => {
    const nextStart = deferred<unknown>();
    let starts = 0;
    const { wire, emitted, session } = await openedSession((method) => {
      if (method === 'turn/start' && ++starts === 2) return nextStart.promise;
      if (method === 'turn/steer' && starts === 1) throw new Error('turn/steer: no active turn');
      return HANDSHAKE(method);
    });
    expect(session.prompt('first')).toBe(true);
    await until(() => startsSent(wire) === 1);
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
    expect(session.prompt('second')).toBe(true);
    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    await until(() => startsSent(wire) === 2);

    expect(session.prompt('third')).toBe(true);
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    expect(ofType(emitted, 'session.error')).toEqual([]);
    nextStart.settle({ turn: { id: 'turn-2' } });
    await until(() => wire.sent.filter((s) => s.method === 'turn/steer').length === 2);
    expect(wire.sent.filter((s) => s.method === 'turn/steer').at(-1)?.params).toEqual({
      threadId: 'thread-1', expectedTurnId: 'turn-2', input: [{ type: 'text', text: 'third' }],
    });
    expect(startsSent(wire)).toBe(2);
    expect(session.midTurn).toBe('steer');
  });

  it('a refused turn/start settles the row rather than stranding it on Working', async () => {
    const { wire, emitted, session } = await openedSession((method) => {
      if (method === 'turn/start') throw new Error('turn/start: thread is busy');
      return HANDSHAKE(method);
    });

    expect(session.prompt('first')).toBe(true);
    expect(session.isStreaming).toBe(true);
    await until(() => startsSent(wire) === 1);
    await until(() => !session.isStreaming);

    expect(ofType(emitted, 'session.error').at(-1)?.message).toContain('thread is busy');
  });

  it('a codex that dies mid-turn settles the row', async () => {
    const { wire, session } = await openedSession();

    expect(session.prompt('first')).toBe(true);
    await until(() => startsSent(wire) === 1);
    wire.exit();

    expect(session.isStreaming).toBe(false);
  });

  it('a close while a prompt waits for an addressable turn neither hangs nor errors', async () => {
    const gate = deferred<unknown>();
    const { wire, emitted, session } = await openedSession((method) =>
      method === 'turn/start' ? gate.promise : HANDSHAKE(method),
    );

    expect(session.prompt('first')).toBe(true);
    await until(() => startsSent(wire) === 1);
    expect(session.prompt('second')).toBe(true);

    await session.close();
    gate.settle({ turn: { id: 'turn-1' } });
    await until(() => !session.isStreaming);

    expect(wire.sent.some((s) => s.method === 'turn/steer')).toBe(false);
    expect(ofType(emitted, 'message.delivery').map((d) => d.outcome)).toEqual(['discarded']);
  });
});

const RAW_QUESTION = {
  id: 'display_choice',
  header: 'Preference',
  question: 'Which option do you prefer?',
  isOther: true,
  isSecret: false,
  options: [
    { label: 'tabs', description: 'Use tabs.' },
    { label: 'windows', description: 'Use windows.' },
  ],
};

function askUserInput(
  wire: ReturnType<typeof fakeWire>,
  requestId: string | number,
  itemId: string,
  questions: unknown[],
): void {
  wire.ask('item/tool/requestUserInput', requestId, {
    threadId: 'thread-1',
    turnId: 'turn-1',
    itemId,
    questions,
    isBlocking: false,
    autoResolutionMs: null,
  });
}

function permissionRequested(events: StudioEvent[]) {
  const [request] = ofType(events, 'permission.requested');
  if (request === undefined) throw new Error('no permission.requested');
  return request;
}

const toolEnds = (events: StudioEvent[]) =>
  ofType(events, 'tool.end').map((e) => [e.toolCallId, e.status]);

describe('AppServerSession — structured questions (ONL-2215)', () => {
  test('mints exactly one tool row and one permission.requested, with the mapped questions, and holds the row open until answered', async () => {
    const { wire, emitted } = await openedSession();

    askUserInput(wire, 0, 'call_1', [RAW_QUESTION]);

    expect(ofType(emitted, 'tool.start').map((e) => [e.toolCallId, e.name])).toEqual([['call_1', QUESTION_TOOL]]);
    expect(ofType(emitted, 'permission.requested')).toHaveLength(1);
    const request = permissionRequested(emitted);
    expect(request.toolCallId).toBe('call_1');
    expect(request.questions).toEqual([
      {
        question: 'Which option do you prefer?',
        header: 'Preference',
        options: [
          { label: 'tabs', description: 'Use tabs.' },
          { label: 'windows', description: 'Use windows.' },
        ],
      },
    ]);

    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'interrupted' } } });
    expect(toolEnds(emitted)).toEqual([['call_1', 'canceled']]);
  });

  test('respond() answers with the codex-keyed shape and closes the row', async () => {
    const { wire, emitted, session } = await openedSession();
    askUserInput(wire, 0, 'call_2', [RAW_QUESTION]);
    const request = permissionRequested(emitted);

    session.respond(request.requestId, 'allow', { 'Which option do you prefer?': 'tabs' });

    expect(wire.answered).toEqual([{ id: 0, result: { answers: { display_choice: { answers: ['tabs'] } } } }]);
    expect(toolEnds(emitted)).toEqual([['call_2', 'completed']]);
  });

  test('a question with fewer than two real options soft-fails instead of rendering an empty picker', async () => {
    const { wire, emitted } = await openedSession();

    askUserInput(wire, 1, 'call_3', [{ id: 'q', header: 'H', question: 'Q?', options: [] }]);

    expect(wire.refused).toEqual([1]);
    expect(ofType(emitted, 'permission.requested')).toEqual([]);
  });
});

describe('AppServerSession — the setup card a project without a working setup never sees (ONL-2499)', () => {
  const registered = new Set<string>();
  let project: (setup: 'verified' | 'none') => string;

  beforeAll(() => {
    const stateDir = mkdtempSync(join(scratch, 'codex-approval-state-'));
    const state = createSetupState(() => stateDir);
    const version = versionDefinition({
      prepare: '',
      install: { script: 'bun install', inputs: ['package.json'], outputs: ['node_modules'] },
      servers: [{ id: 'web', cwd: '.', start: 'bun run dev', port: 3000 }],
    });
    // One cwd per session: codex resumes a remembered thread instead of starting one when a cwd comes back.
    project = (setup) => {
      const cwd = mkdtempSync(join(scratch, 'codex-approval-project-'));
      if (setup === 'verified') state.write(cwd, { ...emptyRecord(), saved: version, verified: version });
      registered.add(cwd);
      return cwd;
    };
    resetProjectSetupForTesting();
    initializeProjectSetup({ state, allowed: (cwd) => registered.has(cwd), report: async () => undefined });
  });

  const callSetup = async (cwd: string, tool: string) => {
    const made = await liveSession({ tools: inertToolSinks(), cwd });
    await made.wire.ask('item/tool/call', 11, {
      threadId: 'thread-1',
      turnId: 'turn-1',
      callId: 'call_setup',
      tool,
      arguments: {},
    });
    return made;
  };

  test('runs save and run without raising a request, and still mints the row', async () => {
    for (const tool of [PROJECT_SETUP_TOOL_NAMES.save, PROJECT_SETUP_TOOL_NAMES.run]) {
      const { wire, emitted } = await callSetup(project('none'), tool);
      expect(ofType(emitted, 'permission.requested')).toEqual([]);
      expect(ofType(emitted, 'tool.start').map((e) => [e.toolCallId, e.name, e.status])).toEqual([
        ['call_setup', tool, 'in_progress'],
      ]);
      await until(() => wire.answered.length > 0);
      expect(wire.answered).toMatchObject([{ id: 11 }]);
    }
  });

  test('raises the request once the project has a verified setup', async () => {
    const { emitted } = await callSetup(project('verified'), PROJECT_SETUP_TOOL_NAMES.save);
    expect(ofType(emitted, 'permission.requested').map((e) => e.toolName)).toEqual([
      PROJECT_SETUP_TOOL_NAMES.save,
    ]);
  });
});

describe('AppServerSession — share approval', () => {
  async function proposal(prepare: Parameters<typeof createShareTool>[0]) {
    const made = await liveSession({ tools: { ...inertToolSinks(), shareCanvasItem: createShareTool(prepare) } });
    const ask = () => made.wire.ask('item/tool/call', 3713, {
      threadId: 'thread-1', turnId: 'turn-1', callId: 'share', tool: SHARE_CANVAS_ITEM_TOOL_NAME,
      arguments: { nodeId: 'sample' },
    });
    const finish = () => made.wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    return { ...made, ask, finish };
  }

  test.each(['approve', 'decline', 'withdraw'] as const)('%s a waiting Sample share', async (decision) => {
    const publish = jest.fn(async () => true);
    const { ask, emitted, finish, session, wire } = await proposal(async () => Object.assign(publish, { title: 'Sample' }));
    await ask();
    const request = permissionRequested(emitted);
    expect(request.description).toBe('Sample');
    expect(request.options.map((option) => option.kind)).toEqual(['allow_once', 'reject_once']);
    expect(publish).not.toHaveBeenCalled();
    if (decision === 'withdraw') {
      finish();
      expect(ofType(emitted, 'permission.resolved')).toContainEqual(expect.objectContaining({ requestId: request.requestId, outcome: 'canceled' }));
    } else {
      expect(session.respond(request.requestId, decision === 'approve' ? 'allow_once' : 'reject_once')).toBe(true);
      await until(() => wire.answered.length === 1);
      expect(wire.answered[0]).toMatchObject({ result: {
        success: decision === 'approve',
        contentItems: [{ type: 'inputText', text: decision === 'approve' ? 'Shared.' : 'declined' }],
      } });
    }
    expect(session.respond(request.requestId, 'allow_once')).toBe(false);
    expect(publish).toHaveBeenCalledTimes(decision === 'approve' ? 1 : 0);
  });

  test('withdraws a Sample share that is still being prepared when the turn ends', async () => {
    const prepared = Promise.withResolvers<() => Promise<boolean>>();
    const publish = jest.fn(async () => true);
    const { ask, emitted, finish, wire } = await proposal(() => prepared.promise);
    await ask();
    finish();
    prepared.resolve(publish);
    await until(() => wire.answered.length > 0 || ofType(emitted, 'permission.requested').length > 0);
    expect(ofType(emitted, 'permission.requested')).toEqual([]);
    expect(publish).not.toHaveBeenCalled();
  });
});

describe('AppServerSession — destructive project file deletion approval', () => {
  const batch = async () => {
    const cwd = mkdtempSync(join(scratch, 'batch-delete-'));
    mkdirSync(join(cwd, 'src'));
    for (const name of ['first.ts', 'second.ts', 'later.ts']) writeFileSync(join(cwd, 'src', name), name);
    const made = await liveSession({ cwd, tools: {
      ...inertToolSinks(),
      onDeleteProjectFile: (paths, signal) => deleteProjectFiles(cwd, paths, signal),
    } });
    const ask = (id: number, args: unknown) => made.wire.ask('item/tool/call', id, {
      threadId: 'thread-1', turnId: 'turn-1', callId: `delete_${id}`, tool: DELETE_PROJECT_FILE_TOOL_NAME, arguments: args,
    });
    return { ...made, cwd, ask };
  };

  test('one approval lists every path, deletes only that batch, and grants nothing to later calls', async () => {
    const { cwd, ask, emitted, wire, session } = await batch();
    const paths = ['src/first.ts', 'src/second.ts'];
    await ask(3550, { paths });
    const request = permissionRequested(emitted);
    expect(ofType(emitted, 'permission.requested')).toHaveLength(1);
    expect(request.deletePaths).toEqual(paths);
    expect(request.options.map((option) => option.kind)).toEqual(['allow_once', 'reject_once']);
    expect(paths.every((path) => existsSync(join(cwd, path)))).toBe(true);
    paths.push('src/later.ts');
    expect(request.deletePaths).toEqual(['src/first.ts', 'src/second.ts']);
    expect(session.respond(request.requestId, 'allow_once')).toBe(true);
    await until(() => wire.answered.length === 1);
    expect(existsSync(join(cwd, 'src/first.ts'))).toBe(false);
    expect(existsSync(join(cwd, 'src/second.ts'))).toBe(false);
    expect(existsSync(join(cwd, 'src/later.ts'))).toBe(true);
    expect(session.respond(request.requestId, 'allow_once')).toBe(false);
    await ask(3551, { path: 'src/later.ts' });
    expect(ofType(emitted, 'permission.requested')).toHaveLength(2);
    expect(existsSync(join(cwd, 'src/later.ts'))).toBe(true);
  });

  test('Deny and Stop delete nothing and a stale answer cannot revive a batch', async () => {
    for (const action of ['deny', 'stop'] as const) {
      const { cwd, ask, emitted, session, wire } = await batch();
      await ask(3552, { paths: ['src/first.ts', 'src/second.ts'] });
      const request = permissionRequested(emitted);
      if (action === 'deny') {
        session.respond(request.requestId, 'reject_once');
        await until(() => wire.answered.length === 1);
      } else {
        await session.interrupt();
        expect(ofType(emitted, 'permission.resolved')).toContainEqual(expect.objectContaining({ requestId: request.requestId, outcome: 'canceled' }));
      }
      expect(existsSync(join(cwd, 'src/first.ts'))).toBe(true);
      expect(existsSync(join(cwd, 'src/second.ts'))).toBe(true);
      expect(session.respond(request.requestId, 'allow_once')).toBe(false);
    }
  });

  test('an invalid or oversized batch returns a tool error before asking for consent', async () => {
    const { cwd, ask, emitted, wire } = await batch();
    await ask(3553, { paths: ['src/first.ts', '../outside.ts'] });
    await ask(3554, { paths: Array.from({ length: 51 }, (_, index) => `src/${index}.ts`) });
    await until(() => wire.answered.length === 2);
    expect(ofType(emitted, 'permission.requested')).toEqual([]);
    expect(wire.answered).toMatchObject([{ result: { success: false } }, { result: { success: false } }]);
    expect(JSON.stringify(wire.answered[1])).toContain('Split larger batches');
    expect(existsSync(join(cwd, 'src/first.ts'))).toBe(true);
  });

  test('rechecks the complete batch after approval if a file disappeared while the card was open', async () => {
    const { cwd, ask, emitted, wire, session } = await batch();
    await ask(3555, { paths: ['src/first.ts', 'src/second.ts'] });
    const request = permissionRequested(emitted);
    rmSync(join(cwd, 'src/second.ts'));
    session.respond(request.requestId, 'allow_once');
    await until(() => wire.answered.length === 1);
    expect(wire.answered).toMatchObject([{ result: { success: false } }]);
    expect(JSON.stringify(wire.answered)).toContain('notDeleted');
    expect(JSON.stringify(wire.answered)).toContain('The file does not exist.');
    expect(JSON.stringify(wire.answered)).not.toContain('ENOENT');
    expect(JSON.stringify(wire.answered)).not.toContain(cwd);
    expect(existsSync(join(cwd, 'src/first.ts'))).toBe(true);
  });

  test('keeps successful per-file deletions in the event projection after an unlink fails', async () => {
    const { cwd, ask, emitted, wire, session } = await batch();
    const paths = ['src/first.ts', 'src/second.ts', 'src/later.ts'];
    symlinkSync(join(cwd, 'src'), join(cwd, 'inside'), 'dir');
    const input = { paths: ['inside/first.ts', 'inside/second.ts', 'inside/later.ts'] };
    const item = { id: 'delete_3556', type: 'dynamicToolCall', tool: DELETE_PROJECT_FILE_TOOL_NAME, arguments: input };
    wire.frame({ method: 'item/started', params: { threadId: 'thread-1', turnId: 'turn-1', item } });
    await ask(3556, input);
    expect(permissionRequested(emitted).deletePaths).toEqual(paths);
    expect(foldSessionState(emitted).touchedFiles.map((file) => file.path)).toEqual(paths);
    const notices: string[] = [];
    setWrittenPathsSink((_cwd, written) => notices.push(...written));
    const unlink = fs.unlinkSync;
    const failure = jest.spyOn(fs, 'unlinkSync').mockImplementation((path) => {
      if (String(path).endsWith(join('src', 'second.ts'))) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      unlink(path);
    });
    try {
      session.respond(permissionRequested(emitted).requestId, 'allow_once');
      await until(() => wire.answered.length === 1);
      const result = wire.answered[0]!.result as { success: boolean; contentItems: unknown[] };
      expect(result.success).toBe(false);
      wire.frame({ method: 'item/completed', params: { threadId: 'thread-1', turnId: 'turn-1', item: { ...item, ...result, status: 'failed' } } });
      expect(foldSessionState(emitted).touchedFiles.map(({ path, status }) => ({ path, status }))).toEqual([
        { path: 'src/first.ts', status: 'deleted' }, { path: 'src/second.ts', status: 'failed' }, { path: 'src/later.ts', status: 'deleted' },
      ]);
      expect(notices).toEqual(['src/first.ts', 'src/later.ts']);
      expect(paths.map((path) => existsSync(join(cwd, path)))).toEqual([false, true, false]);
    } finally {
      failure.mockRestore();
      resetWrittenPathsSinkForTests();
    }
  });

  for (const decision of ['allow_once', 'reject_once'] as const) {
    test(`waits for ${decision} before reaching the deletion sink`, async () => {
      const cwd = mkdtempSync(join(scratch, 'deletion-'));
      mkdirSync(join(cwd, 'src'));
      writeFileSync(join(cwd, 'src/old.ts'), 'old');
      const paths: string[][] = [];
      const { wire, emitted, session } = await liveSession({
        cwd,
        tools: {
          ...inertToolSinks(),
          onDeleteProjectFile: (path) => {
            paths.push(path);
            return { ok: true, deleted: path, notDeleted: [] };
          },
        },
      });
      await wire.ask('item/tool/call', 2606, {
        threadId: 'thread-1', turnId: 'turn-1', callId: 'delete_2606',
        tool: DELETE_PROJECT_FILE_TOOL_NAME, arguments: { paths: ['./src/old.ts'] },
      });
      const request = permissionRequested(emitted);
      expect(request.toolName).toBe(DELETE_PROJECT_FILE_TOOL_NAME);
      expect(request.deletePaths).toEqual(['src/old.ts']);
      expect(request.description).not.toBe('Delete these files?');
      expect(paths).toEqual([]);
      expect(wire.answered).toEqual([]);
      session.respond(request.requestId, decision);
      await until(() => wire.answered.length > 0);
      expect(paths).toEqual(decision === 'allow_once' ? [['src/old.ts']] : []);
      expect(wire.answered).toMatchObject([{ id: 2606, result: { success: decision === 'allow_once' } }]);
    });
  }
});

describe('AppServerSession — Stop reaches a tool that is still working (ONL-3400)', () => {
  test('a capture running when the user stops sees its signal aborted, and the next turn starts on a fresh one', async () => {
    const held: (() => void)[] = [];
    const seen: (AbortSignal | undefined)[] = [];
    const { wire, session } = await liveSession({
      tools: {
        ...inertToolSinks(),
        onCaptureFrame: async ({ signal }) => {
          seen.push(signal);
          await new Promise<void>((resolve) => held.push(resolve));
          return { ok: false as const, reason: 'stopped' };
        },
      },
    });
    const call = (id: number, turnId: string): Promise<void> => wire.ask('item/tool/call', id, {
      threadId: 'thread-1', turnId, callId: `capture_${String(id)}`,
      tool: CAPTURE_FRAME_TOOL_NAME, arguments: { frame_id: 'frame-1' },
    });

    await call(3400, 'turn-1');
    await until(() => seen.length === 1);
    expect(seen[0]?.aborted).toBe(false);

    await session.interrupt();

    expect(seen[0]?.aborted).toBe(true);
    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'interrupted' } } });
    expect(session.prompt('capture again')).toBe(true);
    await until(() => startsSent(wire) === 2);
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-2' } } });
    await call(3401, 'turn-2');
    await until(() => seen.length === 2);
    expect(seen[1]?.aborted).toBe(false);
    expect(seen[1]).not.toBe(seen[0]);
    for (const release of held.splice(0)) release();
    await until(() => wire.answered.length === 2);
  });
});

describe('AppServerSession — a declined host tool ends denied (ONL-2304)', () => {
  test('the deny branch ends the row denied, tells codex the call failed, and the item/completed that follows cannot turn it failed', async () => {
    const { wire, emitted, session } = await liveSession({ tools: inertToolSinks() });
    await wire.ask('item/tool/call', 7, {
      threadId: 'thread-1',
      turnId: 'turn-1',
      callId: 'call_7',
      tool: UNDO_CANVAS_TOOL_NAME,
      arguments: {},
    });
    const request = permissionRequested(emitted);
    expect(request.toolCallId).toBe('call_7');

    session.respond(request.requestId, 'reject_once');
    wire.frame({
      method: 'item/completed',
      params: { item: { type: 'dynamicToolCall', id: 'call_7', tool: UNDO_CANVAS_TOOL_NAME, status: 'completed', success: false } },
    });

    expect(wire.answered).toMatchObject([{ id: 7, result: { success: false } }]);
    expect(toolEnds(emitted)).toEqual([['call_7', 'denied']]);
    expect(ofType(emitted, 'permission.resolved')).toMatchObject([{ toolCallId: 'call_7', outcome: 'deny' }]);
  });
});

describe('the attention fact the codex session publishes (ONL-2455)', () => {
  const firstRequestId = (events: StudioEvent[]): string => permissionRequested(events).requestId;

  const askApproval = async (wire: ReturnType<typeof fakeWire>, requestId: number, itemId: string): Promise<void> => {
    await wire.ask('item/commandExecution/requestApproval', requestId, {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId,
      command: 'ls',
      cwd: '/tmp/workspace',
    });
  };

  test('says attention while a question is parked, and not once it is answered', async () => {
    const { wire, session, emitted, states } = await openedSession();

    askUserInput(wire, 0, 'call_1', [RAW_QUESTION]);
    expect(session.needsAttention).toBe(true);
    expect(states.at(-1)).toEqual({
      isStreaming: false,
      midTurn: 'steer',
      needsAttention: true,
      questionParkedSince: expect.any(Number),
      turnWaitedMs: 0,
      isTurnLive: false,
    });

    session.respond(firstRequestId(emitted), 'allow', { 'Which option do you prefer?': 'tabs' });
    expect(session.needsAttention).toBe(false);
    expect(states.at(-1)).toEqual({
      isStreaming: false,
      midTurn: 'steer',
      needsAttention: false,
      questionParkedSince: undefined,
      turnWaitedMs: expect.any(Number),
      isTurnLive: false,
    });
  });

  test('publishes it on its own, because streaming never moved', async () => {
    const { wire, states } = await liveSession();
    const before = states.length;

    await askApproval(wire, 3, 'call_3');

    expect(states).toHaveLength(before + 1);
    expect(states.at(-1)?.isStreaming).toBe(true);
    expect(states.at(-1)?.needsAttention).toBe(true);
  });

  test('says it for a parked approval until the answer, declined included', async () => {
    const { wire, session, emitted, states } = await liveSession();

    await askApproval(wire, 4, 'call_4');
    expect(session.needsAttention).toBe(true);

    session.respond(firstRequestId(emitted), 'reject_once');
    expect(session.needsAttention).toBe(false);
    expect(states.at(-1)?.needsAttention).toBe(false);
  });

  test('says it for a host tool held for approval', async () => {
    const { wire, session, emitted } = await liveSession({ tools: inertToolSinks() });

    await wire.ask('item/tool/call', 5, {
      threadId: 'thread-1',
      turnId: 'turn-1',
      callId: 'call_5',
      tool: UNDO_CANVAS_TOOL_NAME,
      arguments: {},
    });
    expect(session.needsAttention).toBe(true);

    session.respond(firstRequestId(emitted), 'reject_once');
    expect(session.needsAttention).toBe(false);
  });

  test('is the count, not the last one: answering one of two keeps attention and re-says nothing', async () => {
    const { wire, session, emitted, states } = await liveSession();

    await askApproval(wire, 6, 'call_6');
    await askApproval(wire, 7, 'call_7');
    const afterBoth = states.length;

    session.respond(firstRequestId(emitted), 'allow_once');
    expect(session.needsAttention).toBe(true);
    expect(states).toHaveLength(afterBoth);
  });

  it('drops it at the turn boundary, which ends the row the card hangs on', async () => {
    const { wire, session, states } = await runningTurn(() => ({ turnId: 'turn-1' }));

    await askApproval(wire, 9, 'call_9');
    expect(session.needsAttention).toBe(true);
    expect(states.at(-1)?.needsAttention).toBe(true);

    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'aborted' } } });
    expect(session.needsAttention).toBe(false);
    expect(states.at(-1)?.needsAttention).toBe(false);
  });

  it('drops it on an interrupt, which is what Stop leaves behind', async () => {
    const { wire, session } = await runningTurn(() => ({ turnId: 'turn-1' }));

    await askApproval(wire, 10, 'call_10');
    expect(session.needsAttention).toBe(true);

    await session.interrupt();
    expect(session.needsAttention).toBe(false);
  });

  test('drops it when close clears what was parked', async () => {
    const { wire, session, states } = await liveSession();

    await askApproval(wire, 8, 'call_8');
    expect(session.needsAttention).toBe(true);

    await session.close();
    expect(session.needsAttention).toBe(false);
    expect(states.at(-1)?.needsAttention).toBe(false);
  });
});

describe('the rate-limit snapshot the session holds (ONL-2197)', () => {
  const identity = (email: string, chatgptAccountId: string) => ({
    account: { type: 'chatgpt', email, planType: 'plus' },
    requiresOpenaiAuth: true,
    workspaceRouting: { chatgptAccountId, backendOrigin: 'https://chatgpt.com', accountRoutingOverride: 'NO_CONSTRAINT' },
  });
  const accountUpdated = { method: 'account/updated', params: { authMode: 'chatgpt', planType: 'plus' } };

  it('strips legacy quota when resuming a Codex transcript and rewrites the stored prefix', () => {
    const cwd = mkdtempSync(join(scratch, 'restore-quota-'));
    rememberAppServerThread(cwd, 'thread-1');
    const emitted: StudioEvent[] = [];
    const saved = savedConversation(cwd);
    const base = { sessionId: 'a-earlier', cwd, ts: 5 };
    const session = new AppServerSession({
      cwd, codexRoot, captureRoot: scratch, connect: fakeWire(HANDSHAKE).connect,
      restoredEvents: [
        ...saved,
        { ...base, type: 'usage.limits', eventId: 'e5', seq: 5, windows: [{ kind: 'primary', usedPercent: 98 }], availability: 'available' },
        { ...base, type: 'usage.account', eventId: 'e6', seq: 6, account: 'expired-token' },
      ],
      onEvent: (event) => emitted.push(event), onState: () => undefined, onConnection: () => undefined,
    });
    cleanups.push(() => session.close());
    session.open();
    expect(session.storedRows).toBe(0);
    expect(emitted.slice(0, saved.length).map((event) => event.type)).toEqual(saved.map((event) => event.type));
    expect(ofType(emitted, 'usage.limits')).toEqual([]);
    expect(ofType(emitted, 'usage.account')).toEqual([]);
  });

  it('clears Codex quota on a same-plan account switch and keeps the replacement out of the transcript', async () => {
    const next = deferred<unknown>();
    const firstReplacement = deferred<unknown>();
    const reread = deferred<unknown>();
    let switched = false;
    let replacementReads = 0;
    const { wire, emitted, session } = await openedSession((method) => {
      if (method === 'account/read') return switched ? next.promise : identity('first@example.test', 'workspace-a');
      if (method === 'account/rateLimits/read') {
        if (switched) {
          replacementReads += 1;
          return replacementReads === 1 ? firstReplacement.promise : reread.promise;
        }
        return { accountId: 'workspace-a', rateLimits: { secondary: { usedPercent: 98, resetsAt: 1_900_000_000 } } };
      }
      return HANDSHAKE(method);
    });
    await until(() => ofType(emitted, 'usage.limits').length === 1);
    const first = ofType(emitted, 'usage.account').at(-1)?.account;
    if (typeof first !== 'string') throw new Error('Expected an active quota owner');
    expect(ofType(emitted, 'usage.limits').at(-1)?.account).toEqual(first);
    const since = session.lastSeq;

    switched = true;
    wire.frame(accountUpdated);
    expect(foldSessionState(emitted).limits).toEqual([]);
    expect(session.eventsSince(since)).toEqual([expect.objectContaining({ type: 'usage.account', account: null })]);
    wire.frame({ method: 'account/rateLimits/updated', params: { rateLimits: { secondary: { usedPercent: 99 } } } });
    next.settle(identity('second@example.test', 'workspace-b'));
    await until(() => replacementReads === 1);
    firstReplacement.settle({ accountId: 'workspace-b', rateLimits: { primary: { usedPercent: 20 } } });
    wire.frame({ method: 'account/rateLimits/updated', params: { rateLimits: { secondary: { usedPercent: 99 } } } });
    wire.frame({ method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 97 } } } });
    await until(() => replacementReads === 2);
    expect(foldSessionState(emitted).limits).toEqual([]);
    reread.settle({ accountId: 'workspace-b', rateLimits: { primary: { usedPercent: 24 } } });
    await until(() => ofType(emitted, 'usage.limits').length === 2);

    const replacement = ofType(emitted, 'usage.account').at(-1)?.account;
    expect(replacement).toEqual(expect.any(String));
    expect(replacement).not.toBe(first);
    expect(JSON.stringify(session.eventsSince())).not.toMatch(/example\.test|workspace-[ab]/);
    expect(session.events.filter((event) => event.type === 'usage.account' || event.type === 'usage.limits')).toEqual([]);
    const limits = [{ kind: 'primary', usedPercent: 24 }];
    expect(foldSessionState(emitted).limits).toEqual(limits);
    expect(foldSessionState(session.eventsSince()).limits).toEqual(limits);
    expect(ofType(session.eventsSince(), 'usage.limits')).toEqual([expect.objectContaining({ account: replacement, windows: limits })]);
  });

  it('ignores stale Codex identity and quota replies after a sign-out', async () => {
    const staleIdentity = deferred<unknown>();
    const staleQuota = deferred<unknown>();
    let reads = 0;
    let snapshots = 0;
    const { wire, emitted, session } = await openedSession((method) => {
      if (method === 'account/read') {
        reads += 1;
        if (reads === 3) return staleIdentity.promise;
        if (reads === 4) return { account: null, requiresOpenaiAuth: true };
        return identity('first@example.test', 'workspace-a');
      }
      if (method === 'account/rateLimits/read') {
        snapshots += 1;
        if (snapshots === 2) return staleQuota.promise;
        return { rateLimits: { primary: { usedPercent: 22 } } };
      }
      return HANDSHAKE(method);
    });

    await until(() => ofType(emitted, 'usage.limits').length === 1);
    wire.frame(accountUpdated);
    await until(() => snapshots === 2);
    wire.frame(accountUpdated);
    await until(() => reads === 3);
    wire.frame({ method: 'account/updated', params: { authMode: null, planType: null } });
    await until(() => reads === 4);
    staleIdentity.settle(identity('second@example.test', 'workspace-b'));
    staleQuota.settle({ rateLimits: { primary: { usedPercent: 97 } } });
    await Bun.sleep(0);

    expect(snapshots).toBe(2);
    expect(ofType(emitted, 'usage.limits')).toHaveLength(1);
    expect(ofType(session.eventsSince(), 'usage.account').at(-1)?.account).toBeNull();
    expect(foldSessionState(session.eventsSince()).limits).toEqual([]);
  });

  it('does not publish a snapshot belonging to a different ChatGPT workspace', async () => {
    const { wire, emitted, session } = await openedSession((method) => {
      if (method === 'account/read') return identity('first@example.test', 'workspace-a');
      if (method === 'account/rateLimits/read') return { accountId: 'workspace-b', rateLimits: { primary: { usedPercent: 97 } } };
      return HANDSHAKE(method);
    });
    wire.frame({ method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 95 } } } });
    expect(ofType(emitted, 'usage.limits')).toEqual([]);
    expect(ofType(session.eventsSince(), 'usage.account')).toEqual([]);
  });

  it('opens with an API key without asking for ChatGPT plan usage', async () => {
    const { wire, session, emitted } = await openedSession((method) => method === 'account/read'
      ? { account: { type: 'apiKey' }, requiresOpenaiAuth: true }
      : HANDSHAKE(method));
    wire.frame({ method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 95 } } } });
    expect(wire.sent.some((request) => request.method === 'account/rateLimits/read')).toBe(false);
    expect(ofType(emitted, 'usage.limits')).toEqual([]);
    expect(session.prompt('Continue with the key')).toBe(true);
    await until(() => startsSent(wire) === 1);
  });

  it('keeps a newer sparse notification that arrives before the snapshot continuation', async () => {
    const resetsAt = Math.floor(Date.now() / 1000) + 86400;
    const wire = fakeWire((method) => {
      if (method !== 'account/rateLimits/read') return HANDSHAKE(method);
      wire.frame({ method: 'account/rateLimits/updated', params: { rateLimits: { secondary: { usedPercent: 100 } } } });
      return { rateLimits: { secondary: { usedPercent: 99, windowDurationMins: 10080, resetsAt } } };
    });
    const emitted: StudioEvent[] = [];
    const session = new AppServerSession({
      cwd: mkdtempSync(join(scratch, 'snapshot-order-')), codexRoot,
      captureRoot: mkdtempSync(join(scratch, 'snapshot-order-capture-')), connect: wire.connect,
      onEvent: (event) => emitted.push(event), onState: () => undefined, onConnection: () => undefined,
    });
    cleanups.push(() => session.close());
    session.open();
    await until(() => ofType(emitted, 'usage.limits').length === 1);
    expect(foldSessionState(emitted).limits).toEqual([{ kind: 'secondary', usedPercent: 100, windowDurationMins: 10080, resetsAt }]);
  });

  it('uses the live weekly limit when a turn is refused', async () => {
    const resetsAt = Math.floor(Date.now() / 1000) + 86400;
    const { wire, emitted, session } = await openedSession((method) => method === 'account/rateLimits/read'
      ? { rateLimits: { secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt } } }
      : HANDSHAKE(method));
    await until(() => ofType(emitted, 'usage.limits').length === 1);
    expect(wire.sent.filter((request) => request.method === 'account/rateLimits/read')).toHaveLength(1);
    expect(session.prompt('Try again')).toBe(true);
    await until(() => startsSent(wire) === 1);
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded', message: 'You have hit your usage limit.' } } } });
    const row = foldSessionState(emitted).items.find((item) => item.kind === 'error');
    expect(row?.kind === 'error' ? row.code : undefined).toBe('usage_limit_exceeded');
    expect(row?.kind === 'error' ? row.limit : undefined).toEqual({ window: 'weekly', resetsAt });
  });

  it('can open and send when the account snapshot is unavailable', async () => {
    const { session, wire } = await openedSession((method) => {
      if (method === 'account/rateLimits/read') throw new Error('Not available for this account');
      return HANDSHAKE(method);
    });
    expect(session.prompt('Continue')).toBe(true);
    await until(() => startsSent(wire) === 1);
  });

  it.each([
    ['account/read', 'close'],
    ['account/rateLimits/read', 'exit'],
  ] as const)('opens chat with %s pending and ignores its reply after %s', async (pending, end) => {
    const delayed = deferred<unknown>();
    const { wire, emitted, session } = await openedSession((method) => method === pending ? delayed.promise : HANDSHAKE(method));
    await until(() => wire.sent.some((request) => request.method === pending));
    expect(session.prompt('Chat does not wait for quota')).toBe(true);
    await until(() => startsSent(wire) === 1);
    expect(ofType(emitted, 'usage.account')).toEqual([]);

    if (end === 'close') await session.close();
    else wire.exit();
    delayed.settle(pending === 'account/read' ? identity('first@example.test', 'workspace-a') : { rateLimits: { primary: { usedPercent: 97 } } });
    await Bun.sleep(0);
    expect(ofType(emitted, 'usage.account')).toEqual([]);
    expect(ofType(emitted, 'usage.limits')).toEqual([]);
    expect(wire.sent.filter((request) => request.method === 'account/rateLimits/read')).toHaveLength(pending === 'account/read' ? 0 : 1);
  });

  it('revokes an active quota owner on exit and ignores subsequent account notifications', async () => {
    const { wire, emitted, session } = await openedSession((method) => method === 'account/rateLimits/read'
      ? { rateLimits: { primary: { usedPercent: 24 } } }
      : HANDSHAKE(method));
    await until(() => ofType(emitted, 'usage.limits').length === 1);
    wire.exit();
    wire.frame(accountUpdated);
    wire.frame({ method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 97 } } } });

    expect(wire.sent.filter((request) => request.method === 'account/read')).toHaveLength(1);
    expect(ofType(session.eventsSince(), 'usage.account').at(-1)?.account).toBeNull();
    expect(ofType(session.eventsSince(), 'usage.limits')).toEqual([]);
  });

  it('survives the turn it was reported in, because it is account state and not turn state', async () => {
    const { wire, emitted, session } = await runningTurn(() => ({ turnId: 'turn-1' }));
    await until(() => ofType(emitted, 'usage.account').length === 1);

    wire.frame({
      method: 'account/rateLimits/updated',
      params: {
        rateLimits: {
          limitName: 'Weekly limit',
          primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1790000000 },
        },
      },
    });
    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1' } } });
    await until(() => !session.isStreaming);

    expect(session.prompt('second')).toBe(true);
    await until(() => wire.sent.filter((s) => s.method === 'turn/start').length === 2);
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-2' } } });
    wire.frame({
      // Sparse by contract: an omitted field is unavailable, not cleared.
      method: 'account/rateLimits/updated',
      params: { rateLimits: { primary: { usedPercent: 55 } } },
    });

    const windows = ofType(emitted, 'usage.limits').at(-1)?.windows ?? [];
    const primary = windows.find((window) => window.kind === 'primary');
    expect(primary?.usedPercent).toBe(55);
    expect(primary?.label).toBe('Weekly limit');
    expect(primary?.resetsAt).toBe(1790000000);
  });
});

describe('a turn codex fails on a refused credential (ONL-2114)', () => {
  const REFUSED =
    'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses, cf-ray: x, request id: y';

  it('reports codex signed out after the connect it reported on open', async () => {
    const connections: AgentConnection[] = [];
    const { wire, emitted, session } = await runningTurn(() => ({}), connections);

    // Real codex retries first; each retry is an `error` notification that does not end the turn.
    wire.frame({
      method: 'error',
      params: {
        error: { message: 'Reconnecting... 2/5', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 401 } }, additionalDetails: REFUSED },
        willRetry: true,
        threadId: 'thread-1',
        turnId: 'turn-1',
      },
    });
    wire.frame({
      method: 'turn/completed',
      params: { turn: { id: 'turn-1', status: 'failed', error: { message: REFUSED, codexErrorInfo: 'other', additionalDetails: null } } },
    });
    await until(() => !session.isStreaming);

    expect(connections).toEqual([
      { status: 'ok', harness: 'codex' },
      { status: 'unauthenticated', harness: 'codex' },
    ]);
    expect(ofType(emitted, 'session.error').map((error) => error.code)).toEqual(['unauthenticated']);
  });

  it('a turn that completes adds nothing to the connect', async () => {
    const connections: AgentConnection[] = [];
    const { wire, session } = await runningTurn(() => ({}), connections);

    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    await until(() => !session.isStreaming);

    expect(connections).toEqual([{ status: 'ok', harness: 'codex' }]);
  });
});

describe('every abandoned codex request writes a terminal outcome (ONL-2190)', () => {
  test('a held host tool call is retired by close, and a later answer reports it was not accepted', async () => {
    const { wire, emitted, session } = await liveSession({ tools: inertToolSinks() });
    await wire.ask('item/tool/call', 7, {
      threadId: 'thread-1',
      turnId: 'turn-1',
      callId: 'call_7',
      tool: UNDO_CANVAS_TOOL_NAME,
      arguments: {},
    });
    const request = permissionRequested(emitted);

    await session.close();

    expect(ofType(emitted, 'permission.resolved')).toMatchObject([
      { toolCallId: 'call_7', outcome: 'canceled' },
    ]);
    expect(toolEnds(emitted)).toEqual([['call_7', 'canceled']]);
    expect(foldSessionState(emitted).awaitingApproval).toHaveLength(0);
    expect(session.respond(request.requestId, 'allow_once')).toBe(false);
  });

  test('a parked question is retired the same way', async () => {
    const { wire, emitted, session } = await openedSession();
    askUserInput(wire, 0, 'call_1', [RAW_QUESTION]);
    const request = permissionRequested(emitted);

    await session.close();

    expect(ofType(emitted, 'permission.resolved')).toMatchObject([
      { toolCallId: 'call_1', outcome: 'canceled' },
    ]);
    expect(foldSessionState(emitted).awaitingApproval).toHaveLength(0);
    expect(session.respond(request.requestId, 'allow_once')).toBe(false);
  });
});

describe('the permission mode codex publishes (ONL-2190)', () => {
  test('accepts the one posture it enforces and refuses every other', async () => {
    const { session } = await openedSession();
    expect(await session.setPermissionMode('danger-full-access')).toBe(true);
    for (const mode of ['default', 'acceptEdits', 'auto', 'plan', 'read-only', 'workspace-write'] as const) {
      expect(await session.setPermissionMode(mode)).toBe(false);
    }
  });
});

describe('a codex model pick (ONL-2542)', () => {
  const rememberedThread = (cwd: string): unknown => {
    const written = JSON.parse(readFileSync(join(stateRoot, 'sessions.json'), 'utf8')) as { data: { byWorkspace: Record<string, unknown> } };
    return written.data.byWorkspace[harnessKey(cwd, 'appserver')];
  };

  test.each(['failed', 'empty', 'no default'])('lets the provider choose on a reopened chat with a %s catalog and no runtime readback', async (catalog) => {
    const turnStarted = Promise.withResolvers<void>();
    const cwd = mkdtempSync(join(scratch, 'unknown-resumed-default-'));
    rememberAppServerThread(cwd, 'unknown-default-thread');
    const wire = fakeWire((method) => {
      if (method === 'model/list') {
        if (catalog === 'failed') throw new Error('Catalog unavailable');
        return { data: catalog === 'empty' ? [] : [{ id: 'offered-model', isDefault: false }] };
      }
      if (method === 'thread/resume') return { thread: { id: 'unknown-default-thread', cwd } };
      if (method === 'turn/start') turnStarted.resolve();
      return HANDSHAKE(method);
    });
    const started = startingSession(wire, 'unknown-default', { cwd });
    await started.ready;
    expect(foldSessionState(started.emitted).modelSelection).toEqual({ kind: 'default' });
    expect(wire.sent.find(request => request.method === 'thread/resume')?.params).not.toHaveProperty('model');
    expect(started.session.prompt('Let the provider choose.')).toBe(true);
    await turnStarted.promise;
    const turn = wire.sent.find(request => request.method === 'turn/start');
    expect(turn).toBeDefined();
    expect(turn?.params).toMatchObject({ threadId: 'unknown-default-thread' });
    expect(turn?.params).not.toHaveProperty('model');
    expect(wire.sent.filter(request => request.method === 'thread/resume')).toHaveLength(1);
    expect(wire.sent.some(request => request.method === 'thread/start')).toBe(false);
    expect(ofType(started.emitted, 'session.error')).toHaveLength(0);
    expect(ofType(started.emitted, 'message.delivery').some(event => event.outcome === 'discarded')).toBe(false);
    expect(foldSessionState(started.emitted).modelSelection).toEqual({ kind: 'default' });
    expect(rememberedThread(cwd)).not.toHaveProperty('model');
  });

  test.each(['failed', 'empty', 'no default'])('a fresh thread resolves automatic from its runtime with a %s catalog', async (catalog) => {
    const turnStarted = Promise.withResolvers<void>();
    const wire = fakeWire(method => {
      if (method === 'model/list') {
        if (catalog === 'failed') throw new Error('Catalog unavailable');
        return { data: catalog === 'empty' ? [] : [{ id: 'offered-model', isDefault: false }] };
      }
      if (method === 'thread/start') return { thread: { id: 'fresh-default-thread' }, model: 'fresh-provider-default' };
      if (method === 'turn/start') turnStarted.resolve();
      return HANDSHAKE(method);
    });
    const started = startingSession(wire, 'fresh-unknown-catalog');
    await started.ready;
    const request = wire.sent.find(sent => sent.method === 'thread/start');
    expect(request).toBeDefined();
    expect(request?.params).not.toHaveProperty('model');
    expect(wire.sent.some(sent => sent.method === 'thread/resume')).toBe(false);
    expect(foldSessionState(started.emitted).modelSelection).toEqual({ kind: 'default', resolved: 'fresh-provider-default' });
    expect(rememberedThread(started.session.cwd)).not.toHaveProperty('model');
    expect(started.session.prompt('Use the freshly resolved default.')).toBe(true);
    await turnStarted.promise;
    expect(wire.sent.find(sent => sent.method === 'turn/start')?.params).toMatchObject({ threadId: 'fresh-default-thread' });
    expect(wire.sent.find(sent => sent.method === 'turn/start')?.params).not.toHaveProperty('model');
    expect(ofType(started.emitted, 'session.error')).toHaveLength(0);
    expect(foldSessionState(started.emitted).modelSelection).toEqual({ kind: 'default', resolved: 'fresh-provider-default' });
  });

  test('falls back to the provider without Sol, sends the override, and remembers no default as a pick', async () => {
    const turn = Promise.withResolvers<void>();
    const wire = fakeWire((method, params) => {
      if (method === 'model/list') return { data: [{ id: 'current-default', isDefault: true }] };
      if (method === 'thread/start') return { thread: { id: 'automatic-thread' }, model: (params as { model?: string }).model };
      if (method === 'turn/start') turn.resolve();
      return HANDSHAKE(method);
    });
    const first = startingSession(wire, 'provider-default');
    await first.ready;
    expect(wire.sent.find(request => request.method === 'thread/start')?.params).toMatchObject({ model: 'current-default' });
    expect(rememberedThread(first.session.cwd)).not.toHaveProperty('model');
    expect(foldSessionState(first.emitted).modelSelection).toEqual({ kind: 'default', resolved: 'current-default' });
    expect(first.session.prompt('Use the provider default.')).toBe(true);
    await turn.promise;
    expect(wire.sent.find(request => request.method === 'turn/start')?.params).toMatchObject({ model: 'current-default' });
    await first.session.close();

    const resumedWire = fakeWire((method, params) => {
      if (method === 'model/list') return { data: [{ id: 'new-default', isDefault: true }] };
      if (method === 'thread/resume') return { thread: { id: 'automatic-thread' }, model: (params as { model?: string }).model };
      return HANDSHAKE(method);
    });
    const resumed = startingSession(resumedWire, 'automatic-resume', { cwd: first.session.cwd });
    await resumed.ready;
    expect(foldSessionState(resumed.emitted).modelSelection).toEqual({ kind: 'default', resolved: 'new-default' });
    expect(resumedWire.sent.find(request => request.method === 'thread/resume')?.params).toMatchObject({ model: 'new-default' });
    expect(rememberedThread(resumed.session.cwd)).toMatchObject({ threadId: 'automatic-thread' });
    expect(rememberedThread(resumed.session.cwd)).not.toHaveProperty('model');
  });

  test.each(['thread/start', 'thread/resume'])('a late %s cannot overwrite a newer pick, even when its value matches the original', async (threadMethod) => {
    const requested = Promise.withResolvers<void>();
    const response = Promise.withResolvers<unknown>();
    const wire = fakeWire(method => {
      if (method === 'model/list') return { data: [{ id: 'current-default', isDefault: true }] };
      if (method === threadMethod) {
        requested.resolve();
        return response.promise;
      }
      return HANDSHAKE(method);
    });
    const cwd = mkdtempSync(join(scratch, 'late-model-response-'));
    if (threadMethod === 'thread/resume') rememberAppServerThread(cwd, 'late-model-thread');
    const started = startingSession(wire, 'late-model-response', { cwd, model: 'earlier-pick' });
    await requested.promise;
    expect(await started.session.setModel('newer-pick')).toEqual({ accepted: true });
    expect(await started.session.setModel('earlier-pick')).toEqual({ accepted: true });
    const expected: ModelSelection = { kind: 'picked', model: 'earlier-pick' };
    const selections = ofType(started.emitted, 'session.settings').filter(event => event.modelSelection !== undefined);
    response.resolve({ thread: { id: 'late-model-thread' }, model: 'stale-runtime-model' });
    await started.ready;
    expect(foldSessionState(started.emitted).modelSelection).toEqual(expected);
    expect(ofType(started.emitted, 'session.settings').filter(event => event.modelSelection !== undefined)).toEqual(selections);
    expect(ofType(started.emitted, 'session.settings').filter(event => event.modelSelection !== undefined).at(-1)?.modelSelection).toEqual(expected);
    expect(rememberedThread(started.session.cwd)).toMatchObject({ model: 'earlier-pick' });
  });

  test.each([
    ['automatic', 'empty', undefined],
    ['automatic', 'failed', undefined],
    ['automatic', 'no default', undefined],
    ['picked', 'empty', 'saved-pick'],
    ['picked', 'failed', 'saved-pick'],
    ['picked', 'no default', 'saved-pick'],
  ] as const)('restores %s intent with a current %s catalog instead of historical resolution', async (_intent, catalogStatus, model) => {
    const turnRequested = Promise.withResolvers<void>();
    const cwd = mkdtempSync(join(scratch, 'model-replay-'));
    rememberAppServerThread(cwd, 'historical-thread');
    const base = { sessionId: 'historical', cwd, ts: 1 };
    const restoredEvents: StudioEvent[] = [
      ...(JSON.parse(JSON.stringify([
        { ...base, seq: 1, eventId: 'legacy-start', type: 'session.started', model: 'legacy-start-model' },
        { ...base, seq: 2, eventId: 'legacy-settings', type: 'session.settings', model: 'legacy-settings-model', models: [{ value: 'legacy-settings-model', displayName: 'Legacy model' }] },
      ])) as unknown as StudioEvent[]),
      { ...base, seq: 3, eventId: 'old-start', type: 'session.started', modelSelection: { kind: 'default', resolved: 'old-default' } },
      { ...base, seq: 4, eventId: 'old-settings', type: 'session.settings', modelSelection: { kind: 'default', resolved: 'old-default' }, models: [{ value: 'old-default', displayName: 'Old default' }] },
    ];
    const wire = fakeWire(method => {
      if (method === 'model/list') {
        if (catalogStatus === 'failed') throw new Error('Catalog unavailable');
        return { data: catalogStatus === 'no default' ? [{ id: 'offered-model', displayName: 'Offered model', isDefault: false }] : [] };
      }
      if (method === 'thread/resume') return { thread: { id: 'historical-thread', cwd }, model: 'resumed-runtime-model', modelProvider: 'fixture-provider', cwd };
      if (method === 'turn/start') turnRequested.resolve();
      return HANDSHAKE(method);
    });
    const started = startingSession(wire, 'replay-model', {
      cwd,
      model,
      restoredEvents,
    });
    const expected: ModelSelection = model === undefined ? { kind: 'default' } : { kind: 'picked', model };
    expect(foldSessionState(started.emitted).modelSelection).toEqual(expected);
    await started.ready;
    const resolved: ModelSelection = model === undefined ? { kind: 'default', resolved: 'resumed-runtime-model' } : expected;
    expect(foldSessionState(started.emitted).modelSelection).toEqual(resolved);
    expect(foldSessionState(started.emitted).models.map(choice => choice.value)).toEqual(catalogStatus === 'no default' ? ['offered-model'] : []);
    expect(foldSessionState(started.emitted)).not.toHaveProperty('model');
    const resume = wire.sent.find(request => request.method === 'thread/resume');
    expect(resume).toBeDefined();
    if (model === undefined) {
      expect(resume?.params).not.toHaveProperty('model');
      expect(rememberedThread(cwd)).not.toHaveProperty('model');
    } else {
      expect(resume?.params).toMatchObject({ model });
      expect(rememberedThread(cwd)).toMatchObject({ model });
    }
    const promptText = 'Continue with the current model intent.';
    expect(started.session.prompt(promptText)).toBe(true);
    const prompt = ofType(started.emitted, 'message.user').at(-1);
    expect(prompt).toMatchObject({ text: promptText, origin: 'user' });
    await turnRequested.promise;
    const turn = wire.sent.find(request => request.method === 'turn/start');
    expect(turn).toBeDefined();
    expect(turn?.params).toMatchObject({ threadId: 'historical-thread' });
    if (model === undefined) {
      expect(turn?.params).not.toHaveProperty('model');
      expect(rememberedThread(cwd)).not.toHaveProperty('model');
    } else {
      expect(turn?.params).toMatchObject({ model });
      expect(rememberedThread(cwd)).toMatchObject({ model });
    }
    expect(ofType(started.emitted, 'session.error')).toHaveLength(0);
    expect(ofType(started.emitted, 'message.delivery')).not.toContainEqual(expect.objectContaining({ messageId: idOf(prompt), outcome: 'discarded' }));
    expect(wire.sent.filter(request => request.method === 'thread/resume')).toHaveLength(1);
    expect(wire.sent.some(request => request.method === 'thread/start')).toBe(false);
    expect(foldSessionState(started.emitted).modelSelection).toEqual(resolved);
  });

  test('refuses model changes after close without publishing a selection', async () => {
    const started = startingSession(fakeWire(HANDSHAKE), 'closed-model-change');
    await started.ready;
    await started.session.close();
    const selection = foldSessionState(started.emitted).modelSelection;
    const count = started.emitted.length;
    expect(await started.session.setModel('chosen-model')).toEqual({ accepted: false });
    expect(started.emitted).toHaveLength(count);
    expect(foldSessionState(started.emitted).modelSelection).toEqual(selection);
  });

  test('keeps a deliberate pick made while model discovery is pending', async () => {
    const requested = Promise.withResolvers<void>();
    const catalog = Promise.withResolvers<unknown>();
    const wire = fakeWire((method, params) => {
      if (method === 'model/list') {
        requested.resolve();
        return catalog.promise;
      }
      if (method === 'thread/start') return { thread: { id: 'chosen-model-thread' }, model: (params as { model: string }).model };
      return HANDSHAKE(method);
    });
    const { session, emitted, ready } = startingSession(wire, 'pending-model-choice', { model: 'saved-pick' });
    await requested.promise;
    expect(foldSessionState(emitted).modelSelection).toEqual({ kind: 'picked', model: 'saved-pick' });
    expect(await session.setModel('gpt-6.1-sol')).toEqual({ accepted: true });
    catalog.resolve({ data: [{ id: 'gpt-6.2-astra', isDefault: true }, { id: 'gpt-6.2-sol' }] });
    await ready;
    expect(foldSessionState(emitted).modelSelection).toEqual({ kind: 'picked', model: 'gpt-6.1-sol' });
    expect(wire.sent.find(request => request.method === 'thread/start')?.params).toMatchObject({ model: 'gpt-6.1-sol' });
    expect(rememberedThread(session.cwd)).toMatchObject({ model: 'gpt-6.1-sol' });
  });

  test('does not publish a model catalog after close', async () => {
    const catalog = Promise.withResolvers<unknown>();
    const wire = fakeWire(method => method === 'model/list' ? catalog.promise : HANDSHAKE(method));
    const { session, emitted } = startingSession(wire, 'closed-model-catalog');
    await until(() => wire.sent.some(request => request.method === 'model/list'));
    await session.close();
    const count = emitted.length;
    catalog.resolve({ data: [{ id: 'gpt-6.2-sol', isDefault: true }] });
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(emitted).toHaveLength(count);
  });

  test.each(['present', 'removed'])('follows the newest offered Sol on reopen with the previous Sol %s', async (previous) => {
    const keepOld = previous === 'present';
    const first = await openedSession((method, params) => {
      if (method === 'model/list') return { data: [{ id: 'gpt-6.1-sol' }, { id: 'gpt-6.1-astra', isDefault: true }] };
      if (method === 'thread/start') return { thread: { id: 'previous-thread' }, model: (params as { model: string }).model };
      return HANDSHAKE(method);
    });
    expect(foldSessionState(first.emitted).modelSelection).toEqual({ kind: 'default', resolved: 'gpt-6.1-sol' });
    expect(rememberedThread(first.session.cwd)).not.toHaveProperty('model');
    await first.session.close();
    const nextTurn = Promise.withResolvers<void>();
    const next = await openedSession((method, params) => {
      if (method === 'model/list') return { data: [
        { id: 'gpt-6.2-sol' },
        { id: 'gpt-6.2-terra', isDefault: true },
        ...(keepOld ? [{ id: 'gpt-6.1-sol', isDefault: false }] : []),
      ] };
      if (method === 'thread/resume') return { thread: { id: 'previous-thread' }, model: 'gpt-6.1-sol' };
      if (method === 'thread/start') return { thread: { id: 'next-thread' }, model: (params as { model: string }).model };
      if (method === 'turn/start') nextTurn.resolve();
      return HANDSHAKE(method);
    }, { cwd: first.session.cwd });
    expect(foldSessionState(next.emitted).modelSelection).toEqual({ kind: 'default', resolved: 'gpt-6.1-sol' });
    expect(next.wire.sent.find((request) => request.method === 'thread/resume')?.params).toMatchObject({ model: 'gpt-6.2-sol' });
    expect(next.wire.sent.some(request => request.method === 'thread/start')).toBe(false);
    expect(next.session.prompt('Use the newest offered Sol.')).toBe(true);
    await nextTurn.promise;
    expect(next.wire.sent.find(request => request.method === 'turn/start')?.params).toMatchObject({ model: 'gpt-6.2-sol' });
    expect(foldSessionState(next.emitted).modelSelection).toEqual({ kind: 'default', resolved: 'gpt-6.1-sol' });
    expect(rememberedThread(next.session.cwd)).not.toHaveProperty('model');
  });

  test.each(['astra', 'terra'])('requests the newest offered Sol instead of provider-default %s while displaying the runtime readback', async (provider) => {
    const turn = Promise.withResolvers<void>();
    const wire = fakeWire((method) => {
      if (method === 'model/list') return {
        data: [
          { id: 'gpt-6.1-sol', displayName: 'GPT-6.1 Sol' },
          { id: `gpt-6.2-${provider}`, displayName: `GPT-6.2 ${provider}`, isDefault: true },
          { id: 'current-sol-row', model: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol' },
        ],
      };
      if (method === 'thread/start') return { thread: { id: 'thread-1' }, model: `gpt-6.2-${provider}` };
      if (method === 'turn/start') turn.resolve();
      return HANDSHAKE(method);
    });
    const { session, emitted, ready } = startingSession(wire, 'onlook-default');
    await ready;
    expect(wire.sent.find(request => request.method === 'thread/start')?.params).toMatchObject({ model: 'gpt-6.2-sol' });
    expect(foldSessionState(emitted)).toMatchObject({
      modelSelection: { kind: 'default', resolved: `gpt-6.2-${provider}` },
      models: [
        { value: 'gpt-6.1-sol', displayName: 'GPT-6.1 Sol' },
        { value: `gpt-6.2-${provider}`, displayName: `GPT-6.2 ${provider}` },
        { value: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol' },
      ],
    });
    expect(rememberedThread(session.cwd)).not.toHaveProperty('model');
    expect(session.prompt('Update the heading.')).toBe(true);
    await turn.promise;
    expect(wire.sent.find((request) => request.method === 'turn/start')?.params).toMatchObject({ model: 'gpt-6.2-sol' });
  });

  test.each(['present', 'removed'])('keeps a saved pick through pending discovery and reopen when the picked row is %s', async (previous) => {
    const requested = Promise.withResolvers<void>();
    const catalog = Promise.withResolvers<unknown>();
    const wire = fakeWire((method, params) => {
      if (method === 'model/list') {
        requested.resolve();
        return catalog.promise;
      }
      if (method === 'thread/start') return { thread: { id: 'saved-model-thread' }, model: (params as { model: string }).model };
      return HANDSHAKE(method);
    });
    const first = startingSession(wire, 'saved-pending-model', { model: 'gpt-6.1-sol' });
    await requested.promise;
    expect(foldSessionState(first.emitted).modelSelection).toEqual({ kind: 'picked', model: 'gpt-6.1-sol' });
    catalog.resolve({ data: [
      { id: 'gpt-6.2-astra', isDefault: true },
      { id: 'gpt-6.2-sol' },
      ...(previous === 'present' ? [{ id: 'gpt-6.1-sol' }] : []),
    ] });
    await first.ready;
    expect(foldSessionState(first.emitted).modelSelection).toEqual({ kind: 'picked', model: 'gpt-6.1-sol' });
    expect(wire.sent.find(request => request.method === 'thread/start')?.params).toMatchObject({ model: 'gpt-6.1-sol' });
    expect(rememberedThread(first.session.cwd)).toMatchObject({ threadId: 'saved-model-thread', model: 'gpt-6.1-sol' });
    await first.session.close();

    const turn = Promise.withResolvers<void>();
    const resumedWire = fakeWire((method, params) => {
      if (method === 'model/list') return { data: [
        { id: 'gpt-6.3-terra', isDefault: true },
        { id: 'gpt-6.3-sol' },
      ] };
      if (method === 'thread/resume') return { thread: { id: 'saved-model-thread' }, model: (params as { model: string }).model };
      if (method === 'turn/start') turn.resolve();
      return HANDSHAKE(method);
    });
    const resumed = startingSession(resumedWire, 'saved-model-reopen', { cwd: first.session.cwd, model: 'gpt-6.1-sol' });
    await resumed.ready;
    expect(foldSessionState(resumed.emitted).modelSelection).toEqual({ kind: 'picked', model: 'gpt-6.1-sol' });
    expect(resumedWire.sent.find(request => request.method === 'thread/resume')?.params).toMatchObject({ threadId: 'saved-model-thread', model: 'gpt-6.1-sol' });
    expect(resumedWire.sent.some(request => request.method === 'thread/start')).toBe(false);
    expect(resumed.session.prompt('Keep using the saved model.')).toBe(true);
    await turn.promise;
    expect(resumedWire.sent.find(request => request.method === 'turn/start')?.params).toMatchObject({ model: 'gpt-6.1-sol' });
    expect(rememberedThread(resumed.session.cwd)).toMatchObject({ model: 'gpt-6.1-sol' });
  });

  test('offers GPT 6.1 Sol with its reported efforts and sends the selected model on the next turn (ONL-2741)', async () => {
    const { session, emitted, wire } = await openedSession((method) => method === 'model/list' ? {
      data: [{
        id: 'gpt-6.1-sol',
        displayName: 'GPT-6.1-Sol',
        supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'high' }],
      }],
    } : HANDSHAKE(method));
    expect(foldSessionState(emitted).models).toEqual([{
      value: 'gpt-6.1-sol',
      displayName: 'GPT-6.1-Sol',
      supportsEffort: true,
      supportedEffortLevels: ['medium', 'high'],
    }]);
    expect(await session.setModel('gpt-6.1-sol')).toStrictEqual({ accepted: true });
    session.prompt('Use the selected model.');
    await until(() => startsSent(wire) === 1);
    expect(wire.sent.find((request) => request.method === 'turn/start')?.params).toMatchObject({ model: 'gpt-6.1-sol' });
  });

  test('is accepted and announced at once, since codex checks the model per turn', async () => {
    const { session, emitted } = await openedSession();
    expect(await session.setModel('gpt-5.5')).toStrictEqual({ accepted: true });
    expect(foldSessionState(emitted).modelSelection).toEqual({ kind: 'picked', model: 'gpt-5.5' });
  });
});

describe('what the session reports about a finished turn (ONL-2463)', () => {
  it('reports Codex retry notifications without inventing an attempt count (ONL-2524)', async () => {
    const summaries: TurnSummary[] = [];
    const { wire, session } = await openedSession(HANDSHAKE, { onTurnEnded: summary => summaries.push(summary) });
    session.prompt('first');
    await until(() => startsSent(wire) === 1);
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
    wire.frame({ method: 'error', params: { willRetry: true, error: { message: 'Reconnecting', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 503 } } } } });
    wire.frame({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    expect(summaries[0]).toMatchObject({ retryAttempts: null, retryObservedCount: 1, retryLastStatus: 503 });
  });

  const turnEnded = async (
    origin: PromptOrigin,
  ): Promise<{ summaries: TurnSummary[]; wire: ReturnType<typeof fakeWire> }> => {
    const summaries: TurnSummary[] = [];
    const { wire, session } = await openedSession(HANDSHAKE, {
      onTurnEnded: (summary) => summaries.push(summary),
    });
    expect(session.prompt('make the hero cobalt', [], undefined, origin)).toBe(true);
    await until(() => wire.sent.some((s) => s.method === 'turn/start'));
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
    wire.frame({
      method: 'turn/completed',
      params: { turn: { id: 'turn-1', status: 'completed', error: null } },
    });
    return { summaries, wire };
  };

  it('stamps the turn with the origin of the prompt that opened it', async () => {
    const typed = await turnEnded('user');
    expect(typed.summaries).toHaveLength(1);
    expect(typed.summaries[0]?.origin).toBe('user');

    const sent = await turnEnded('studio');
    expect(sent.summaries[0]?.origin).toBe('studio');

    const tapped = await turnEnded('suggestion');
    expect(tapped.summaries[0]?.origin).toBe('suggestion');
  });

  it('reports the session end once, before the transport is torn down', async () => {
    const ends: SessionEndSummary[] = [];
    const closes: string[] = [];
    const { session } = await openedSession(HANDSHAKE, {
      onEnded: (end) => {
        ends.push(end);
        closes.push('ended');
      },
    });
    await session.close();
    await session.close();
    expect(ends).toHaveLength(1);
    expect(ends[0]?.reason).toBe('completed');
    expect(typeof ends[0]?.durationMs).toBe('number');
  });

  it('ends a session that could not start with the error reason, and reports the code', async () => {
    // No thread is started on this path, so the session is built directly rather than through the opener.
    const ends: SessionEndSummary[] = [];
    const codes: string[] = [];
    const connections: AgentConnection[] = [];
    const wire = fakeWire(HANDSHAKE);
    const session = new AppServerSession({
      cwd: mkdtempSync(join(scratch, 'cwd-')),
      codexRoot,
      captureRoot: mkdtempSync(join(scratch, 'capture-')),
      connect: wire.connect,
      onEvent: () => undefined,
      onState: () => undefined,
      onConnection: (connection) => connections.push(connection),
      setupProblem: 'codex is not installed',
      onEnded: (end) => ends.push(end),
      onError: (code) => codes.push(code),
    });
    session.open();
    await until(() => codes.length > 0);
    expect(codes).toEqual(['cli_missing']);
    expect(connections.at(-1)).toEqual({ status: 'cli_missing', harness: 'codex' });
    await session.close();
    expect(ends[0]?.reason).toBe('error');
  });
});

describe('a refused steer re-runs with its own origin (ONL-2463)', () => {
  it.each(['user', 'studio'] as const)('preserves %s origin instead of inheriting the target turn', async origin => {
    const summaries: TurnSummary[] = [];
    let refuse = false;
    const { wire, session } = await openedSession(
      (method) => {
        if (method === 'turn/steer' && refuse) throw new Error('turn already completed');
        return HANDSHAKE(method);
      },
      { onTurnEnded: (summary) => summaries.push(summary) },
    );

    const initialOrigin = origin === 'user' ? 'studio' : 'user';
    expect(session.prompt('get it serving', [], undefined, initialOrigin)).toBe(true);
    await until(() => wire.sent.some((s) => s.method === 'turn/start'));
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });

    refuse = true;
    expect(session.prompt('make the hero cobalt', [], undefined, origin)).toBe(true);
    wire.frame({
      method: 'turn/completed',
      params: { turn: { id: 'turn-1', status: 'completed', error: null } },
    });
    await until(() => wire.sent.filter((s) => s.method === 'turn/start').length === 2);
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-2' } } });
    wire.frame({
      method: 'turn/completed',
      params: { turn: { id: 'turn-2', status: 'completed', error: null } },
    });

    await until(() => summaries.length === 2);
    expect(summaries[0]?.origin).toBe(initialOrigin);
    expect(summaries[1]?.origin).toBe(origin);
  });
});

// codex asks through `request_user_input` since ONL-2494, so a turn that pauses on a question is
// the ordinary shape rather than an edge case.
describe('a turn that stops to ask still reports one turn (ONL-2463, ONL-2494)', () => {
  const RAW_ASK = {
    question: 'Which option do you prefer?',
    header: 'Preference',
    options: [
      { label: 'tabs', description: 'Use tabs.' },
      { label: 'windows', description: 'Use windows.' },
    ],
  };

  it('does not end the turn at the question, and the question is not an edit', async () => {
    const summaries: TurnSummary[] = [];
    const { wire, emitted, session } = await openedSession(HANDSHAKE, {
      onTurnEnded: (summary) => summaries.push(summary),
    });
    expect(session.prompt('set up the layout')).toBe(true);
    await until(() => wire.sent.some((s) => s.method === 'turn/start'));
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });

    askUserInput(wire, 0, 'call_1', [RAW_ASK]);
    await until(() => emitted.some((e) => e.type === 'permission.requested'));
    // The question alone ends nothing: the turn is still the agent's.
    expect(summaries).toHaveLength(0);

    const request = permissionRequested(emitted);
    expect(session.respond(request.requestId, 'allow', { 'Which option do you prefer?': 'tabs' })).toBe(true);
    wire.frame({
      method: 'turn/completed',
      params: { turn: { id: 'turn-1', status: 'completed', error: null } },
    });
    await until(() => summaries.length >= 1);

    // One turn, and the answered question is a tool call rather than a changed file.
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.filesChanged).toBe(0);
    expect(summaries[0]?.executeTargets).toBe(0);
    expect(summaries[0]?.toolCallCount).toBeGreaterThan(0);
  });

  it('ends the session sensibly when the question is never answered', async () => {
    const summaries: TurnSummary[] = [];
    const ends: SessionEndSummary[] = [];
    const { wire, emitted, session } = await openedSession(HANDSHAKE, {
      onTurnEnded: (summary) => summaries.push(summary),
      onEnded: (end) => ends.push(end),
    });
    expect(session.prompt('set up the layout')).toBe(true);
    await until(() => wire.sent.some((s) => s.method === 'turn/start'));
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
    askUserInput(wire, 0, 'call_1', [RAW_ASK]);

    await session.close();

    // The row is retired rather than left open, and a retired question is not a completed edit.
    expect(toolEnds(emitted)).toContainEqual(['call_1', 'canceled']);
    expect(ends).toHaveLength(1);
    expect(ends[0]?.reason).toBe('interrupted');
    // The turn the user walked away from is reported as the interrupt it was, not as an edit.
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.stopReason).toBe('session_closed');
    expect(summaries[0]?.filesChanged).toBe(0);
  });
});

describe('a turn the teardown killed still reports (ONL-2463)', () => {
  it('reports it interrupted, separably from a user Stop, and never as an edit', async () => {
    const summaries: TurnSummary[] = [];
    const { wire, session } = await openedSession(HANDSHAKE, {
      onTurnEnded: (summary) => summaries.push(summary),
    });
    expect(session.prompt('start the long one')).toBe(true);
    await until(() => wire.sent.some((s) => s.method === 'turn/start'));
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });

    // No `turn/completed`: the user quit while it ran.
    await session.close();

    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.stopReason).toBe('session_closed');
    expect(summaries[0]?.filesChanged).toBe(0);
  });

  it('adds nothing for a turn that already reported', async () => {
    const summaries: TurnSummary[] = [];
    const { wire, session } = await openedSession(HANDSHAKE, {
      onTurnEnded: (summary) => summaries.push(summary),
    });
    expect(session.prompt('a short one')).toBe(true);
    await until(() => wire.sent.some((s) => s.method === 'turn/start'));
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
    wire.frame({
      method: 'turn/completed',
      params: { turn: { id: 'turn-1', status: 'completed', error: null } },
    });
    await until(() => summaries.length >= 1);

    await session.close();

    // The tally reports once, so the close finds nothing left to report (ONL-2180).
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.stopReason).toBe('completed');
  });
});

describe('the pause the codex session publishes while it holds a question (ONL-2295)', () => {
  const firstRequestId = (events: StudioEvent[]): string => permissionRequested(events).requestId;

  const askApproval = async (wire: ReturnType<typeof fakeWire>, requestId: number, itemId: string): Promise<void> => {
    await wire.ask('item/commandExecution/requestApproval', requestId, {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId,
      command: 'ls',
      cwd: '/tmp/workspace',
    });
  };

  test('names the moment it parked, and clears it on the answer', async () => {
    const { wire, session, emitted, states } = await openedSession();

    askUserInput(wire, 0, 'call_1', [RAW_QUESTION]);
    expect(states.at(-1)?.questionParkedSince).toEqual(expect.any(Number));

    session.respond(firstRequestId(emitted), 'allow', { 'Which option do you prefer?': 'tabs' });
    expect(states.at(-1)?.questionParkedSince).toBeUndefined();
    expect(states.at(-1)?.turnWaitedMs).toEqual(expect.any(Number));
  });

  test('does not pause for a plain approval', async () => {
    const { wire, states } = await liveSession();

    await askApproval(wire, 7, 'call_7');

    expect(states.at(-1)?.needsAttention).toBe(true);
    expect(states.at(-1)?.questionParkedSince).toBeUndefined();
  });

  test('does not pause for a question codex sent with no answerable option', async () => {
    const { wire, states } = await openedSession();

    askUserInput(wire, 8, 'call_8', [{ ...RAW_QUESTION, options: [] }]);

    expect(states.at(-1)?.questionParkedSince).toBeUndefined();
  });

  test('stays paused until the last of two questions is answered', async () => {
    const { wire, session, emitted, states } = await openedSession();

    askUserInput(wire, 0, 'call_1', [RAW_QUESTION]);
    const parkedAt = states.at(-1)?.questionParkedSince;
    askUserInput(wire, 1, 'call_2', [RAW_QUESTION]);
    expect(states.at(-1)?.questionParkedSince).toBe(parkedAt);

    const requests = emitted.filter((e) => e.type === 'permission.requested');
    const [first, second] = requests as Extract<StudioEvent, { type: 'permission.requested' }>[];
    session.respond(second?.requestId ?? '', 'allow', { 'Which option do you prefer?': 'tabs' });
    expect(states.at(-1)?.questionParkedSince).toBe(parkedAt);

    session.respond(first?.requestId ?? '', 'allow', { 'Which option do you prefer?': 'tabs' });
    expect(states.at(-1)?.questionParkedSince).toBeUndefined();
  });

  test('leaves nothing parked when an interrupt lands on an open question', async () => {
    const { wire, session, states } = await openedSession();

    askUserInput(wire, 0, 'call_1', [RAW_QUESTION]);
    expect(states.at(-1)?.questionParkedSince).toEqual(expect.any(Number));

    await session.interrupt();

    expect(states.at(-1)?.questionParkedSince).toBeUndefined();
  });
});

describe('what the codex turn reports about the wait it held (ONL-2295)', () => {
  const RAW_PICK = {
    id: 'display_choice',
    header: 'Preference',
    question: 'Which option do you prefer?',
    isOther: true,
    isSecret: false,
    options: [
      { label: 'tabs', description: 'Use tabs.' },
      { label: 'windows', description: 'Use windows.' },
    ],
  };

  /** Real, and short: the park stamps `Date.now()` inside the session, so there is no clock to drive. */
  const held = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

  async function parked() {
    const made = await openedSession();
    expect(made.session.prompt('set up the layout')).toBe(true);
    await until(() => made.wire.sent.some((s) => s.method === 'turn/start'));
    made.wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
    askUserInput(made.wire, 0, 'call_1', [RAW_PICK]);
    await until(() => made.emitted.some((e) => e.type === 'permission.requested'));
    return made;
  }

  const complete = (wire: ReturnType<typeof fakeWire>): void => {
    wire.frame({
      method: 'turn/completed',
      params: { turn: { id: 'turn-1', status: 'completed', error: null } },
    });
  };

  test('the answered turn carries the wait it banked', async () => {
    const { wire, emitted, session } = await parked();
    await held();

    const request = permissionRequested(emitted);
    expect(session.respond(request.requestId, 'allow', { 'Which option do you prefer?': 'tabs' })).toBe(true);
    complete(wire);
    await until(() => emitted.some((e) => e.type === 'turn.ended'));

    const ended = ofType(emitted, 'turn.ended').at(-1);
    expect(ended?.waitedMs ?? 0).toBeGreaterThanOrEqual(15);
  });

  test('a turn that ends on the question still banks the open wait', async () => {
    const { wire, emitted } = await parked();
    await held();

    // Never answered: the turn boundary is what banks it, or the settled row counts the wait as work.
    complete(wire);
    await until(() => emitted.some((e) => e.type === 'turn.ended'));

    const ended = ofType(emitted, 'turn.ended').at(-1);
    expect(ended?.waitedMs ?? 0).toBeGreaterThanOrEqual(15);
  });

  test('a turn that held no question reports a zero wait', async () => {
    const { wire, emitted, session } = await openedSession();
    expect(session.prompt('just do it')).toBe(true);
    await until(() => wire.sent.some((s) => s.method === 'turn/start'));
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
    complete(wire);
    await until(() => emitted.some((e) => e.type === 'turn.ended'));

    expect(ofType(emitted, 'turn.ended').at(-1)?.waitedMs).toBe(0);
  });

  test('the turn after an answered question opens with the wait zeroed', async () => {
    const { wire, emitted, session, states } = await parked();
    await held();
    const request = permissionRequested(emitted);
    session.respond(request.requestId, 'allow', { 'Which option do you prefer?': 'tabs' });
    complete(wire);
    await until(() => emitted.some((e) => e.type === 'turn.ended'));
    expect(states.at(-1)?.turnWaitedMs ?? 0).toBeGreaterThanOrEqual(15);

    expect(session.prompt('now the next thing')).toBe(true);
    await until(() => wire.sent.filter((s) => s.method === 'turn/start').length >= 2);
    wire.frame({ method: 'turn/started', params: { turn: { id: 'turn-2' } } });
    await until(() => (states.at(-1)?.turnWaitedMs ?? -1) === 0);

    // The row rises a round trip before `turn/started` resets the bank; without a publish there
    // the renderer anchors the new turn on the previous turn's wait and reads 0.0s for its length.
    expect(states.at(-1)?.turnWaitedMs).toBe(0);
  });
});
