import '../testing/dom.js';
import { afterEach, describe, expect, test } from 'bun:test';
import type { AgentAppResult, AgentAppRow, AgentAppsSnapshot, RendererTelemetryEvent, SettingsState } from '@studio/events';
import { installBridge } from '../testing/bridge.js';
import { resetSettingsPrimeForTests, useSettingsStore } from '../settings/store.js';
import { agentAppView, connectAgentApp, connectedAgentApps, openAgentSetup, refreshAgentApps, showsAskYourAgent, useAgentAppsStore, type AgentAppsState } from './agentApps.js';

const QUIET: Pick<AgentAppsState, 'busy' | 'failures' | 'reached' | 'arrived' | 'connectedHere'> = { busy: null, failures: {}, reached: [], arrived: [], connectedHere: [] };
const row = (over: Partial<AgentAppRow> = {}): AgentAppRow => ({ id: 'claude-code', isInstalled: true, entry: 'none', ...over });

describe('what a row offers', () => {
  test('every app not set up offers Connect, installed or not', () => {
    expect(agentAppView(row(), QUIET)).toMatchObject({ status: 'installed', action: 'connect' });
    expect(agentAppView(row({ isInstalled: false, blocker: 'not-installed' }), QUIET)).toMatchObject({ status: 'not-installed', action: 'connect' });
    expect(agentAppView(row(), { ...QUIET, failures: { 'claude-code': 'not-installed' } })).toMatchObject({ status: 'not-installed', action: 'connect' });
  });

  test('a connected app is teal only while its agent is connected; set up earlier, it carries the plain mark', () => {
    expect(agentAppView(row({ entry: 'current' }), QUIET)).toMatchObject({ status: 'connected', tone: 'done', action: 'remove' });
    expect(agentAppView(row({ entry: 'current' }), { ...QUIET, arrived: ['claude-code'] })).toMatchObject({ status: 'connected', tone: 'live' });
    expect(agentAppView(row({ entry: 'current' }), { ...QUIET, arrived: ['claude-code'], reached: ['claude-code'] })).toMatchObject({ status: 'working', tone: 'live' });
  });

  test('Claude Desktop connected here asks to be reopened until its agent arrives', () => {
    const desktop = row({ id: 'claude-desktop', entry: 'current' });
    expect(agentAppView(desktop, { ...QUIET, connectedHere: ['claude-desktop'] }).status).toBe('restart');
    expect(agentAppView(desktop, { ...QUIET, connectedHere: ['claude-desktop'], arrived: ['claude-desktop'] }).status).toBe('connected');
    expect(agentAppView(desktop, QUIET).status).toBe('connected');
  });

  test('an entry for an old address offers Reconnect, and one Onlook did not write offers Replace', () => {
    expect(agentAppView(row({ entry: 'stale' }), QUIET)).toMatchObject({ status: 'stale', action: 'reconnect' });
    expect(agentAppView(row({ entry: 'foreign' }), QUIET)).toMatchObject({ status: 'taken', action: 'replace' });
    expect(agentAppView(row(), { ...QUIET, failures: { 'claude-code': 'foreign' } })).toMatchObject({ status: 'taken', action: 'replace' });
  });

  test('an app set up but not installed is set up for later: the plain mark, never Connected', () => {
    expect(agentAppView(row({ entry: 'current', isInstalled: false, blocker: 'not-installed' }), QUIET)).toMatchObject({ status: 'not-installed', tone: 'done', action: 'remove' });
  });

  test('a failed change offers Try again', () => {
    expect(agentAppView(row(), { ...QUIET, failures: { 'claude-code': 'cli-failed' } })).toMatchObject({ status: 'failed', action: 'retry' });
    expect(agentAppView(row({ entry: 'unreadable' }), QUIET)).toMatchObject({ status: 'failed', action: 'retry' });
  });
});

test('the app connected here last leads, before apps that were connected already', () => {
  const rows = [row({ id: 'claude-code', entry: 'current' }), row({ id: 'codex', entry: 'current' }), row({ id: 'antigravity', entry: 'current' })];
  expect(connectedAgentApps({ rows, connectedHere: ['codex', 'antigravity'] })).toEqual(['antigravity', 'codex', 'claude-code']);
  expect(connectedAgentApps({ rows: [row({ entry: 'stale' })], connectedHere: ['claude-code'] })).toEqual([]);
});

describe('"Ask your agent" in place of the first project', () => {
  const none = { rows: [row()], connectedHere: [], arrived: [], hasAnyCalled: false };
  test('shows with an agent app set up and no subscription', () => {
    expect(showsAskYourAgent({ isOn: true, hasSubscription: false, ...none, rows: [row({ entry: 'current' })] })).toBe(true);
    expect(showsAskYourAgent({ isOn: true, hasSubscription: true, ...none, rows: [row({ entry: 'current' })] })).toBe(false);
    expect(showsAskYourAgent({ isOn: false, hasSubscription: false, ...none, rows: [row({ entry: 'current' })] })).toBe(false);
  });

  test('an agent Onlook set nothing up for counts once it has called', () => {
    expect(showsAskYourAgent({ isOn: true, hasSubscription: false, ...none })).toBe(false);
    expect(showsAskYourAgent({ isOn: true, hasSubscription: false, ...none, hasAnyCalled: true })).toBe(true);
  });
});

test('an app set up but not installed unlocks neither Continue nor "Ask your agent"', () => {
  const later = [row({ id: 'antigravity', entry: 'current', isInstalled: false })];
  expect(connectedAgentApps({ rows: later, connectedHere: ['antigravity'] })).toEqual([]);
  expect(showsAskYourAgent({ isOn: true, hasSubscription: false, rows: later, connectedHere: ['antigravity'], arrived: [], hasAnyCalled: false })).toBe(false);
});

describe('the rows the dialog shows', () => {
  afterEach(() => {
    useAgentAppsStore.setState({ rows: [], busy: null, failures: {}, connectedHere: [], openFrom: null });
  });

  test('a list read before a connect settled does not put the old row back', async () => {
    const before = row({ id: 'antigravity' });
    const after = row({ id: 'antigravity', entry: 'current' });
    let answerList: (snapshot: AgentAppsSnapshot) => void = () => undefined;
    installBridge({
      telemetryEvent: () => {},
      agentAppsList: () => new Promise<AgentAppsSnapshot>((resolve) => { answerList = resolve; }),
      agentAppsConnect: async (): Promise<AgentAppResult> => ({ ok: true, row: after }),
    });
    useAgentAppsStore.setState({ rows: [before] });
    const listed = refreshAgentApps();
    await connectAgentApp('antigravity');
    answerList({ rows: [before], connectionFile: 'mcp.json' });
    await listed;
    expect(useAgentAppsStore.getState().rows).toEqual([after]);
  });

  test('of two list reads, the older answer never lands over the newer', async () => {
    const answers: ((snapshot: AgentAppsSnapshot) => void)[] = [];
    installBridge({ telemetryEvent: () => {}, agentAppsList: () => new Promise<AgentAppsSnapshot>((resolve) => { answers.push(resolve); }) });
    const first = refreshAgentApps();
    const second = refreshAgentApps();
    answers[1]!({ rows: [row({ entry: 'current' })], connectionFile: 'mcp.json' });
    await second;
    answers[0]!({ rows: [row()], connectionFile: 'mcp.json' });
    await first;
    expect(useAgentAppsStore.getState().rows).toEqual([row({ entry: 'current' })]);
  });
});

describe('the Projects screen card', () => {
  afterEach(() => {
    useAgentAppsStore.setState({ rows: [], busy: null, failures: {}, connectedHere: [], openFrom: null });
    resetSettingsPrimeForTests();
  });

  test('opening setup from the card reports it opened from the Projects screen', () => {
    const sent: RendererTelemetryEvent[] = [];
    installBridge({ telemetryEvent: (event) => { sent.push(event); }, agentAppsList: async () => ({ rows: [], connectionFile: 'mcp.json' }) });
    openAgentSetup({ entryPoint: 'projects' });
    expect(sent).toEqual([{ event: 'outside_agent_setup_step', properties: { step: 'opened', entry_point: 'projects' } }]);
  });

  test('connecting an app, from onboarding or anywhere, resolves the card; a refused connect leaves it', async () => {
    let resolves = 0;
    let answer: AgentAppResult = { ok: false, failure: 'unreadable', row: row({ id: 'antigravity', entry: 'unreadable' }) };
    installBridge({
      telemetryEvent: () => {},
      agentAppsConnect: async () => answer,
      settingsResolveAgentSetupCard: async (): Promise<SettingsState> => { resolves += 1; return { agentSetupCardResolved: true }; },
    });
    useAgentAppsStore.setState({ openFrom: 'onboarding' });
    await connectAgentApp('antigravity');
    expect(resolves).toBe(0);
    answer = { ok: true, row: row({ id: 'antigravity', entry: 'current' }) };
    await connectAgentApp('antigravity');
    expect(resolves).toBe(1);
    expect(useSettingsStore.getState().agentSetupCardResolved).toBe(true);
  });
});
