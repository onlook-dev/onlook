import '../testing/dom.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { AgentAppResult, AgentAppRow, AgentAppsSnapshot, SettingsState } from '@studio/events';
import { installBridge } from '../testing/bridge.js';
import { resetSettingsPrimeForTests, useSettingsStore } from '../settings/store.js';
import { agentAppView, connectAgentApp, connectedAgentApps, noteSignInEnded, refreshAgentApps, refreshOnReturn, removeAgentApp, showsAskYourAgent, useAgentAppsStore, type AgentAppsState } from './agentApps.js';

const QUIET: Pick<AgentAppsState, 'busy' | 'failures' | 'signIns' | 'reached' | 'arrived'> = { busy: [], failures: {}, signIns: {}, reached: [], arrived: [] };
const SIGNED_IN: AgentAppsState['signIns'] = { 'claude-code': 'signed-in', codex: 'signed-in', antigravity: 'signed-in' };
const settle = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0); });
const row = (over: Partial<AgentAppRow> = {}): AgentAppRow => ({ id: 'claude-code', isInstalled: true, entry: 'none', ...over });

describe('what a row offers', () => {
  test('an installed app not set up offers Connect, and one not installed offers Get', () => {
    expect(agentAppView(row(), QUIET)).toMatchObject({ status: 'installed', action: 'connect' });
    expect(agentAppView(row({ isInstalled: false, blocker: 'not-installed' }), QUIET)).toEqual({ id: 'claude-code', status: 'not-installed', action: 'get', isBusy: false });
    expect(agentAppView(row(), { ...QUIET, failures: { 'claude-code': 'not-installed' } })).toEqual({ id: 'claude-code', status: 'not-installed', action: 'get', isBusy: false });
  });

  test('a connected app is teal only while its agent is connected; signed in earlier, it carries the plain mark', () => {
    expect(agentAppView(row({ entry: 'current' }), { ...QUIET, signIns: SIGNED_IN })).toMatchObject({ status: 'connected', tone: 'done', action: 'remove' });
    expect(agentAppView(row({ entry: 'current' }), { ...QUIET, arrived: ['claude-code'] })).toMatchObject({ status: 'connected', tone: 'live' });
    expect(agentAppView(row({ entry: 'current' }), { ...QUIET, arrived: ['claude-code'], reached: ['claude-code'] })).toMatchObject({ status: 'working', tone: 'live' });
  });

  test('an app set up but not signed in offers Sign in, and one whose check has not answered carries no mark', () => {
    expect(agentAppView(row({ entry: 'current' }), { ...QUIET, signIns: { 'claude-code': 'signed-out' } })).toMatchObject({ status: 'signed-out', tone: 'attention', action: 'sign-in', secondary: 'remove' });
    expect(agentAppView(row({ entry: 'current' }), QUIET)).toEqual({ id: 'claude-code', status: 'connected', action: 'remove', isBusy: false });
    expect(agentAppView(row({ entry: 'current' }), { ...QUIET, signIns: { 'claude-code': 'unknown' } }).tone).toBeUndefined();
  });

  test('a sign-in still running shows as signing in and offers to start it again, or Remove', () => {
    expect(agentAppView(row({ entry: 'current' }), { ...QUIET, signIns: { 'claude-code': 'pending' } })).toMatchObject({ status: 'signing-in', action: 'sign-in-again', secondary: 'remove' });
  });

  test('where its sign-in cannot start from Onlook, an app not signed in offers no Sign in', () => {
    expect(agentAppView(row({ entry: 'current', canSignIn: false }), { ...QUIET, signIns: { 'claude-code': 'signed-out' } })).toEqual({ id: 'claude-code', status: 'signed-out', tone: 'attention', action: 'remove', isBusy: false });
  });

  test('with no hosted server, an app says so and offers no Try again; an old entry can still be removed', () => {
    expect(agentAppView(row({ blocker: 'no-server' }), QUIET)).toEqual({ id: 'claude-code', status: 'no-server', isBusy: false });
    expect(agentAppView(row(), { ...QUIET, failures: { 'claude-code': 'no-server' } })).toEqual({ id: 'claude-code', status: 'no-server', isBusy: false });
    expect(agentAppView(row({ blocker: 'no-server', entry: 'stale' }), QUIET)).toMatchObject({ status: 'no-server', action: 'remove' });
  });

  test('an app not installed never offers Replace, which would need the app, and offers Get instead', () => {
    expect(agentAppView(row({ entry: 'foreign', isInstalled: false, blocker: 'not-installed' }), QUIET)).toEqual({ id: 'claude-code', status: 'not-installed', action: 'get', isBusy: false });
    expect(agentAppView(row({ id: 'antigravity', isInstalled: false, blocker: 'not-installed' }), { ...QUIET, failures: { antigravity: 'foreign' } })).toEqual({ id: 'antigravity', status: 'not-installed', action: 'get', isBusy: false });
  });

  test('an entry for an old address offers Reconnect, and one Onlook did not write offers Replace', () => {
    expect(agentAppView(row({ entry: 'stale' }), QUIET)).toMatchObject({ status: 'stale', action: 'reconnect', secondary: 'remove' });
    expect(agentAppView(row({ entry: 'foreign' }), QUIET)).toMatchObject({ status: 'taken', action: 'replace' });
    expect(agentAppView(row(), { ...QUIET, failures: { 'claude-code': 'foreign' } })).toMatchObject({ status: 'taken', action: 'replace' });
  });

  test('an app uninstalled with Onlook still in its settings offers Remove, never Connected, unless Remove needs the app', () => {
    for (const entry of ['current', 'stale'] as const) {
      const left = row({ id: 'antigravity', entry, isInstalled: false, blocker: 'not-installed' });
      expect(agentAppView(left, { ...QUIET, signIns: SIGNED_IN })).toEqual({ id: 'antigravity', status: 'leftover', action: 'remove', isBusy: false });
      expect(agentAppView({ ...left, id: 'claude-code', canRemove: false }, { ...QUIET, signIns: SIGNED_IN })).toEqual({ id: 'claude-code', status: 'not-installed', action: 'get', isBusy: false });
    }
  });

  test('a failed change offers Try again', () => {
    expect(agentAppView(row(), { ...QUIET, failures: { 'claude-code': 'cli-failed' } })).toMatchObject({ status: 'failed', action: 'retry' });
    expect(agentAppView(row({ entry: 'unreadable' }), QUIET)).toMatchObject({ status: 'failed', action: 'retry' });
  });
});

test('the app connected here last leads, before apps that were connected already', () => {
  const rows = [row({ id: 'claude-code', entry: 'current' }), row({ id: 'codex', entry: 'current' }), row({ id: 'antigravity', entry: 'current' })];
  expect(connectedAgentApps({ rows, signIns: SIGNED_IN, connectedHere: ['codex', 'antigravity'] })).toEqual(['antigravity', 'codex', 'claude-code']);
  expect(connectedAgentApps({ rows: [row({ entry: 'stale' })], signIns: SIGNED_IN, connectedHere: ['claude-code'] })).toEqual([]);
});

test('an app set up but not signed in is not connected', () => {
  const rows = [row({ entry: 'current' })];
  expect(connectedAgentApps({ rows, signIns: {}, connectedHere: ['claude-code'] })).toEqual([]);
  expect(connectedAgentApps({ rows, signIns: { 'claude-code': 'signed-out' }, connectedHere: [] })).toEqual([]);
  expect(showsAskYourAgent({ isOn: true, hasSubscription: false, rows, signIns: { 'claude-code': 'signed-out' }, connectedHere: [], arrived: [], hasAnyCalled: false })).toBe(false);
});

describe('"Ask your agent" in place of the first project', () => {
  const none = { rows: [row()], signIns: SIGNED_IN, connectedHere: [], arrived: [], hasAnyCalled: false };
  test('shows with an agent app set up and signed in, and no subscription', () => {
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
  expect(connectedAgentApps({ rows: later, signIns: SIGNED_IN, connectedHere: ['antigravity'] })).toEqual([]);
  expect(showsAskYourAgent({ isOn: true, hasSubscription: false, rows: later, signIns: SIGNED_IN, connectedHere: ['antigravity'], arrived: [], hasAnyCalled: false })).toBe(false);
});

describe('the rows the dialog shows', () => {
  afterEach(() => {
    useAgentAppsStore.setState({ rows: [], busy: [], failures: {}, signIns: {}, connectedHere: [], entryPoint: null });
  });

  test('each app set up is asked whether it is signed in, and an app no longer set up drops its answer', async () => {
    const asked: string[] = [];
    installBridge({
      telemetryEvent: () => {},
      agentAppsList: async () => ({ rows: [row({ entry: 'current' }), row({ id: 'codex' })], connectionFile: 'mcp.json' }),
      agentAppsCheck: async (id) => {
        asked.push(id);
        return 'signed-out';
      },
    });
    useAgentAppsStore.setState({ signIns: { codex: 'signed-in' } });
    await refreshAgentApps();
    expect(asked).toEqual(['claude-code']);
    expect(useAgentAppsStore.getState().signIns).toEqual({ 'claude-code': 'signed-out' });
  });

  test('coming back to Onlook asks only the apps set up and not signed in, and never Claude chat', async () => {
    const asked: string[] = [];
    installBridge({ telemetryEvent: () => {}, agentAppsCheck: async (id) => { asked.push(id); return 'signed-out'; } });
    const rows = [row({ entry: 'current' }), row({ id: 'codex', entry: 'current' }), row({ id: 'claude-desktop', entry: 'current' }), row({ id: 'antigravity' })];
    useAgentAppsStore.setState({ isPrimed: true, rows, signIns: { 'claude-code': 'signed-in' } });
    await refreshOnReturn(1_000_000);
    expect(asked).toEqual(['codex']);
  });

  test('coming back to Onlook while a setup surface shows an app not installed reads the list again, so an app installed meanwhile offers Connect', async () => {
    let installed = false;
    installBridge({ telemetryEvent: () => {}, agentAppsCheck: async () => 'unknown', agentAppsList: async () => ({ rows: [row({ id: 'antigravity', isInstalled: installed, ...(installed ? {} : { blocker: 'not-installed' as const }) })], connectionFile: 'mcp.json' }) });
    useAgentAppsStore.setState({ isPrimed: true, entryPoint: 'settings', rows: [row({ id: 'antigravity', isInstalled: false, blocker: 'not-installed' })], signIns: {} });
    installed = true;
    await refreshOnReturn(1_500_000);
    const [antigravity] = useAgentAppsStore.getState().rows;
    expect(agentAppView(antigravity!, QUIET)).toMatchObject({ status: 'installed', action: 'connect' });
    useAgentAppsStore.setState({ entryPoint: null, rows: [] });
  });

  test('reading the list again on return asks only the apps set up and not signed in, as any return does', async () => {
    const asked: string[] = [];
    let lists = 0;
    const listed = [row({ entry: 'current' }), row({ id: 'codex', entry: 'current' }), row({ id: 'claude-desktop', entry: 'current' }), row({ id: 'antigravity', isInstalled: false, blocker: 'not-installed' })];
    installBridge({ telemetryEvent: () => {}, agentAppsCheck: async (id) => { asked.push(id); return 'signed-out'; }, agentAppsList: async () => { lists += 1; return { rows: listed, connectionFile: 'mcp.json' }; } });
    useAgentAppsStore.setState({ isPrimed: true, entryPoint: 'settings', rows: listed, signIns: { 'claude-code': 'signed-in', 'claude-desktop': 'signed-in' } });
    await refreshOnReturn(1_600_000);
    expect(lists).toBe(1);
    expect(asked).toEqual(['codex']);
  });

  test('coming back to Onlook asks at most once at a time, and not again within ten seconds', async () => {
    let answer: (signIn: 'signed-out') => void = () => undefined;
    let asks = 0;
    installBridge({ telemetryEvent: () => {}, agentAppsCheck: () => { asks += 1; return new Promise((resolve) => { answer = resolve; }); } });
    useAgentAppsStore.setState({ isPrimed: true, rows: [row({ entry: 'current' })], signIns: {} });
    const first = refreshOnReturn(2_000_000);
    await refreshOnReturn(2_020_000);
    expect(asks).toBe(1);
    answer('signed-out');
    await first;
    await refreshOnReturn(2_005_000);
    expect(asks).toBe(1);
    const third = refreshOnReturn(2_031_000);
    expect(asks).toBe(2);
    answer('signed-out');
    await third;
  });

  test('a sign-in that ended asks that app again, and asks nothing for an app with no current entry', async () => {
    const asked: string[] = [];
    installBridge({ telemetryEvent: () => {}, agentAppsCheck: async (id) => { asked.push(id); return 'signed-in'; } });
    useAgentAppsStore.setState({ rows: [row({ entry: 'current' }), row({ id: 'codex' })], signIns: { 'claude-code': 'pending' } });
    await noteSignInEnded('claude-code');
    await noteSignInEnded('codex');
    expect(asked).toEqual(['claude-code']);
    expect(useAgentAppsStore.getState().signIns['claude-code']).toBe('signed-in');
  });

  test('a remove that failed asks the app again, since it may have signed out before failing', async () => {
    installBridge({
      telemetryEvent: () => {},
      agentAppsRemove: async (): Promise<AgentAppResult> => ({ ok: false, failure: 'cli-failed', row: row({ entry: 'current' }) }),
      agentAppsCheck: async () => 'signed-out',
    });
    useAgentAppsStore.setState({ rows: [row({ entry: 'current' })], signIns: { 'claude-code': 'signed-in' } });
    await removeAgentApp('claude-code');
    expect(useAgentAppsStore.getState().signIns['claude-code']).toBe('signed-out');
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
  beforeEach(() => {
    resetSettingsPrimeForTests();
  });

  afterEach(() => {
    useAgentAppsStore.setState({ rows: [], busy: [], failures: {}, connectedHere: [], entryPoint: null });
    resetSettingsPrimeForTests();
  });

  test('connecting an app, from onboarding or anywhere, resolves the card; a refused connect leaves it', async () => {
    let resolves = 0;
    let answer: AgentAppResult = { ok: false, failure: 'unreadable', row: row({ id: 'antigravity', entry: 'unreadable' }) };
    installBridge({
      telemetryEvent: () => {},
      agentAppsConnect: async () => answer,
      settingsResolveAgentSetupCard: async (): Promise<SettingsState> => { resolves += 1; return { agentSetupCardResolved: true }; },
    });
    useAgentAppsStore.setState({ entryPoint: 'onboarding' });
    await connectAgentApp('antigravity');
    expect(resolves).toBe(0);
    answer = { ok: true, row: row({ id: 'antigravity', entry: 'current' }) };
    await connectAgentApp('antigravity');
    expect(resolves).toBe(1);
    expect(useSettingsStore.getState().agentSetupCardResolved).toBe(true);
  });
});

describe('changes on more than one row', () => {
  afterEach(() => {
    useAgentAppsStore.setState({ rows: [], busy: [], failures: {}, connectedHere: [], entryPoint: null });
  });

  test('a press on a second row while the first is changing waits its turn instead of being dropped', async () => {
    const calls: string[] = [];
    let finishFirst: () => void = () => {};
    installBridge({
      telemetryEvent: () => {},
      agentAppsCheck: async () => 'signed-out',
      agentAppsConnect: async ({ id }) => {
        calls.push(`start ${id}`);
        if (id === 'codex') await new Promise<void>((resolve) => { finishFirst = resolve; });
        calls.push(`end ${id}`);
        return { ok: true, row: row({ id, entry: 'current' }) };
      },
    });
    const first = connectAgentApp('codex');
    const second = connectAgentApp('claude-code');
    await settle();
    expect(useAgentAppsStore.getState().busy).toEqual(['codex', 'claude-code']);
    expect(calls).toEqual(['start codex']);
    finishFirst();
    await Promise.all([first, second]);
    expect(calls).toEqual(['start codex', 'end codex', 'start claude-code', 'end claude-code']);
    expect(useAgentAppsStore.getState().busy).toEqual([]);
  });

  test('a second press on a row already waiting runs nothing more', async () => {
    let connects = 0;
    installBridge({ telemetryEvent: () => {}, agentAppsCheck: async () => 'signed-out', agentAppsConnect: async ({ id }) => { connects += 1; return { ok: true, row: row({ id, entry: 'current' }) }; } });
    await Promise.all([connectAgentApp('codex'), connectAgentApp('codex')]);
    expect(connects).toBe(1);
  });

  test('a change that throws still frees the rows waiting behind it', async () => {
    installBridge({
      telemetryEvent: () => {},
      agentAppsCheck: async () => 'signed-out',
      agentAppsConnect: async ({ id }) => {
        if (id === 'codex') throw new Error('refused');
        return { ok: true, row: row({ id, entry: 'current' }) };
      },
    });
    useAgentAppsStore.setState({ rows: [row({ id: 'codex' }), row()] });
    await Promise.all([connectAgentApp('codex'), connectAgentApp('claude-code')]);
    expect(useAgentAppsStore.getState().rows.find((item) => item.id === 'claude-code')?.entry).toBe('current');
    expect(useAgentAppsStore.getState().busy).toEqual([]);
  });
});
