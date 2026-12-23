import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, expect, test } from 'bun:test';
import {
  cleanupTempFixtures,
  makeStateRoot,
  makeWorkspaceRoot,
  restoreWorkspaceRoot,
} from '@studio/fixtures';
import type { AgentBackend, BackendState, SessionHarness } from './backend.js';
import { agentActivity, createAgentActivity } from './agent-busy.js';
import { AgentHost } from './index.js';
import { SessionMap } from './session-map.js';
import { rememberProject, resetWorkspaceCache } from '../workspace/store.js';
import { resetSessionsCache } from './sessions.js';
import { resetTranscriptCache } from './transcript.js';

const savedStateRoot = process.env['STUDIO_STATE_ROOT'];

afterAll(() => {
  if (savedStateRoot === undefined) delete process.env['STUDIO_STATE_ROOT'];
  else process.env['STUDIO_STATE_ROOT'] = savedStateRoot;
  restoreWorkspaceRoot();
  resetSessionsCache();
  resetTranscriptCache();
  cleanupTempFixtures();
});

const hosts: AgentHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.dispose();
});

const PROBE_SPAN_MS = 1_000;

/** `totals` moves nothing, so reading it at two instants tells which phase the process-wide clock has open (ONL-3793). */
function busyPhaseIsOpen(): boolean {
  const at = performance.now();
  return agentActivity.totals(at + PROBE_SPAN_MS).busy - agentActivity.totals(at).busy > PROBE_SPAN_MS / 2;
}

function registerWorkspaces(name: string, names: readonly string[]): string[] {
  const root = makeWorkspaceRoot({ name: `agent-busy-${name}` });
  process.env['STUDIO_WORKSPACE_ROOT'] = root;
  process.env['STUDIO_STATE_ROOT'] = makeStateRoot({ name: `agent-busy-${name}` });
  resetWorkspaceCache();
  resetSessionsCache();
  resetTranscriptCache();
  return names.map((workspaceName) => {
    const workspacePath = join(root, workspaceName, 'main');
    mkdirSync(workspacePath, { recursive: true });
    rememberProject({
      workspacePath,
      workspaceName,
      branchName: `test/${workspaceName}`,
      baseBranch: 'main',
      sourceRepoName: `${workspaceName}-source`,
      sourcePath: join(root, `${workspaceName}-source`),
      sourceRepoRoot: join(root, `${workspaceName}-source`),
      repoIdentity: `agent-busy-${workspaceName}`,
      copiedEnvFiles: [],
    });
    return workspacePath;
  });
}

function fakeBackend(cwd: string, harness: SessionHarness): { session: AgentBackend; setStreaming: (on: boolean) => void } {
  let streaming = false;
  const session: AgentBackend = {
    id: `session-${cwd}`,
    cwd,
    harness,
    events: [],
    get isStreaming(): boolean {
      return streaming;
    },
    isTurnLive: false,
    midTurn: 'steer',
    lastSeq: 0,
    eventsSince: () => [],
    welcome: () => {},
    open: () => {},
    prompt: () => true,
    answerQuestion: () => false,
    dismissQuestion: () => Promise.resolve(false),
    respond: () => true,
    setPermissionMode: async () => true,
    setModel: async () => ({ accepted: true }),
    setEffort: async () => {},
    interrupt: async () => {},
    close: async () => {},
  };
  return {
    session,
    setStreaming: (on) => {
      streaming = on;
    },
  };
}

async function hostWithProjects(name: string, names: readonly string[]) {
  const paths = registerWorkspaces(name, names);
  const backends = new Map<string, ReturnType<typeof fakeBackend>>();
  const reports = new Map<string, (state: BackendState) => void>();
  const host = new AgentHost(false, new SessionMap(), (cwd, harness, _tools, _onEvent, _onConnection, onState) => {
    const backend = fakeBackend(cwd, harness);
    backends.set(cwd, backend);
    reports.set(cwd, onState);
    return backend.session;
  });
  hosts.push(host);
  for (const cwd of paths) await host.command({ type: 'session.start', cwd }, cwd);
  const stream = (cwd: string, isStreaming: boolean): void => {
    backends.get(cwd)?.setStreaming(isStreaming);
    reports.get(cwd)?.({ isStreaming, midTurn: 'steer', isTurnLive: isStreaming });
  };
  return { host, paths, stream };
}

test('counts exactly the turn it was told about as busy time', () => {
  let now = 1_000;
  const activity = createAgentActivity(false, () => now);
  now = 2_000;
  activity.note(true);
  now = 5_500;
  activity.note(false);
  expect(activity.totals(6_000)).toEqual({ idle: 1_500, busy: 3_500 });
});

test('a repeated report of the same aggregate moves nothing', () => {
  let now = 0;
  const activity = createAgentActivity(false, () => now);
  now = 100;
  activity.note(true);
  now = 400;
  activity.note(true);
  now = 900;
  activity.note(true);
  expect(activity.totals(1_000)).toEqual({ idle: 100, busy: 900 });
  now = 1_000;
  activity.note(false);
  activity.note(false, 1_500);
  expect(activity.totals(2_000)).toEqual({ idle: 1_100, busy: 900 });
});

test('a clock opened while the agent is already working starts busy, and reads at its own clock', () => {
  let now = 3_000;
  const activity = createAgentActivity(true, () => now);
  expect(activity.totals()).toEqual({ idle: 0, busy: 0 });
  now = 4_000;
  expect(activity.totals()).toEqual({ idle: 0, busy: 1_000 });
});

test('a turn reported through the host runs the clock busy and ends it idle', async () => {
  const { paths, stream } = await hostWithProjects('one-turn', ['alpha']);
  const [alpha] = paths as [string];
  expect(busyPhaseIsOpen()).toBe(false);
  stream(alpha, true);
  expect(busyPhaseIsOpen()).toBe(true);
  stream(alpha, false);
  expect(busyPhaseIsOpen()).toBe(false);
});

test('a second project streaming holds the clock busy until the last one stops', async () => {
  const { paths, stream } = await hostWithProjects('two-turns', ['alpha', 'beta']);
  const [alpha, beta] = paths as [string, string];
  stream(alpha, true);
  const opened = agentActivity.totals(performance.now());
  stream(beta, true);
  const after = agentActivity.totals(performance.now());
  expect(after.idle).toBe(opened.idle);
  stream(alpha, false);
  expect(busyPhaseIsOpen()).toBe(true);
  stream(beta, false);
  expect(busyPhaseIsOpen()).toBe(false);
});

test('a session torn down while it streams returns the clock to idle', async () => {
  const { host, paths, stream } = await hostWithProjects('teardown', ['alpha']);
  const [alpha] = paths as [string];
  stream(alpha, true);
  expect(busyPhaseIsOpen()).toBe(true);
  await host.releaseWorkspace(alpha);
  expect(busyPhaseIsOpen()).toBe(false);
});

test('a session adopted at startup while already streaming starts the clock busy', async () => {
  const [alpha] = registerWorkspaces('adopted', ['alpha']) as [string];
  const sessions = new SessionMap();
  const adopted = fakeBackend(alpha, 'claude');
  adopted.setStreaming(true);
  sessions.set(adopted.session);
  hosts.push(new AgentHost(false, sessions));
  expect(busyPhaseIsOpen()).toBe(true);
});

test('answers whether a session is streaming right now, from the phase it opened on and every report since', () => {
  let now = 0;
  expect(createAgentActivity(true, () => now).streaming()).toBe(true);
  const activity = createAgentActivity(false, () => now);
  expect(activity.streaming()).toBe(false);
  now = 100;
  activity.note(true);
  expect(activity.streaming()).toBe(true);
  now = 200;
  activity.note(true);
  expect(activity.streaming()).toBe(true);
  now = 300;
  activity.note(false);
  expect(activity.streaming()).toBe(false);
});

test('a turn reported through the host answers streaming while the turn runs (ONL-3796)', async () => {
  const { paths, stream } = await hostWithProjects('streaming-now', ['alpha', 'beta']);
  const [alpha, beta] = paths as [string, string];
  expect(agentActivity.streaming()).toBe(false);
  stream(alpha, true);
  expect(agentActivity.streaming()).toBe(true);
  stream(beta, true);
  stream(alpha, false);
  expect(agentActivity.streaming()).toBe(true);
  stream(beta, false);
  expect(agentActivity.streaming()).toBe(false);
});
