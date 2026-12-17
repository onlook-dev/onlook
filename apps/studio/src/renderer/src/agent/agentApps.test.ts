import '../testing/dom.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { AgentAppResult, AgentAppRow, AgentAppsSnapshot, OnlookState, SettingsState } from '@studio/events';
import { deferred, installBridge } from '../testing/bridge.js';
import { resetSettingsPrimeForTests, useSettingsStore } from '../settings/store.js';
import { agentAppView, hasAgentApp, shownAgentApps, loadLocalSignIns, removeLocalSignIn, signOutAgent, connectAgentApp, connectedAgentApps, noteAccountGrants, noteCopied, noteSignInEnded, signInAgentApp, refreshAgentApps, refreshOnReturn, removeAgentApp, setUpAgentApps, showsAskYourAgent, subscribeToAgentApps, useAgentAppsStore, type AgentAppsState } from './agentApps.js';
import { hideAgentAccess, loadAgentAccess, useAgentAccessStore, watchAgentAccess } from './agentAccess.js';

const QUIET: Pick<AgentAppsState, 'busy' | 'failures' | 'signIns' | 'reached' | 'arrived'> = { busy: [], failures: {}, signIns: {}, reached: [], arrived: [] };
const SIGNED_IN: AgentAppsState['signIns'] = { 'claude-code': 'signed-in', codex: 'signed-in', 'claude-desktop': 'signed-in' };
const settle = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0); });
const row = (over: Partial<AgentAppRow> = {}): AgentAppRow => ({ id: 'claude-code', isInstalled: true, entry: 'none', ...over });
const onlook = (over: Partial<OnlookState>): OnlookState => ({ revision: 1, session: 'signed-in', connection: 'connected', me: null, profile: null, ...over });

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

  test('an app set up but not signed in offers Sign in and Remove, and one nothing has confirmed never reads connected', () => {
    expect(agentAppView(row({ entry: 'current' }), { ...QUIET, signIns: { 'claude-code': 'signed-out' } })).toMatchObject({ status: 'signed-out', tone: 'attention', action: 'sign-in', secondary: 'remove' });
    expect(agentAppView(row({ entry: 'current' }), QUIET)).toEqual({ id: 'claude-code', status: 'unchecked', action: 'remove', isBusy: false });
    expect(agentAppView(row({ entry: 'current' }), { ...QUIET, signIns: { 'claude-code': 'unknown' } })).toEqual({ id: 'claude-code', status: 'unchecked', action: 'remove', isBusy: false });
  });

  test('Claude offers no Connect while the account’s list, which says whether it has one, is being read', () => {
    const claude = row({ id: 'claude-desktop' });
    expect(agentAppView(claude, { ...QUIET, claudeChatGrant: 'checking' })).toEqual({ id: 'claude-desktop', status: 'checking', isBusy: false });
    expect(agentAppView(claude, { ...QUIET, claudeChatGrant: 'none' })).toMatchObject({ status: 'installed', action: 'connect' });
    expect(agentAppView(claude, { ...QUIET, claudeChatGrant: 'unknown' })).toMatchObject({ status: 'installed', action: 'connect' });
  });

  test('only Claude Code and Codex read as being checked while their check runs, and an answer already in stays on the row', () => {
    const checking: AgentAppsState['checking'] = ['claude-code', 'codex', 'antigravity'];
    const current = { ...QUIET, checking };
    expect(agentAppView(row({ entry: 'current' }), current)).toEqual({ id: 'claude-code', status: 'checking', action: 'remove', isBusy: false });
    expect(agentAppView(row({ id: 'codex', entry: 'current' }), current)).toMatchObject({ status: 'checking' });
    expect(agentAppView(row({ id: 'antigravity', entry: 'current', canConnect: false }), current)).toMatchObject({ status: 'unchecked' });
    expect(agentAppView(row({ entry: 'current' }), { ...current, signIns: SIGNED_IN })).toMatchObject({ status: 'connected' });
    expect(agentAppView(row({ entry: 'current' }), { ...current, signIns: { 'claude-code': 'signed-out' } })).toMatchObject({ status: 'signed-out' });
  });

  test('a sign-in still running shows as signing in and offers to start it again, or Remove', () => {
    expect(agentAppView(row({ entry: 'current' }), { ...QUIET, signIns: { 'claude-code': 'pending' } })).toMatchObject({ status: 'signing-in', action: 'sign-in-again', secondary: 'remove' });
  });

  test('where its sign-in cannot start from Onlook, an app not signed in offers the setup help and Remove, never Sign in or the prompt', () => {
    expect(agentAppView(row({ entry: 'current', canSignIn: false }), { ...QUIET, signIns: { 'claude-code': 'signed-out' } })).toEqual({ id: 'claude-code', status: 'signed-out', tone: 'attention', action: 'help', secondary: 'remove', isBusy: false });
  });

  test('with no hosted server, an app says so and offers no Try again; an old entry can still be removed', () => {
    expect(agentAppView(row({ blocker: 'no-server' }), QUIET)).toEqual({ id: 'claude-code', status: 'no-server', isBusy: false });
    expect(agentAppView(row(), { ...QUIET, failures: { 'claude-code': 'no-server' } })).toEqual({ id: 'claude-code', status: 'no-server', isBusy: false });
    expect(agentAppView(row({ blocker: 'no-server', entry: 'stale' }), QUIET)).toMatchObject({ status: 'no-server', action: 'remove' });
  });

  test('an app not installed never offers Replace, which would need the app, and offers Get instead', () => {
    expect(agentAppView(row({ entry: 'foreign', isInstalled: false, blocker: 'not-installed' }), QUIET)).toEqual({ id: 'claude-code', status: 'not-installed', action: 'get', isBusy: false });
    expect(agentAppView(row({ id: 'codex', isInstalled: false, blocker: 'not-installed' }), { ...QUIET, failures: { codex: 'foreign' } })).toEqual({ id: 'codex', status: 'not-installed', action: 'get', isBusy: false });
  });

  test('an entry for an old address offers Reconnect, and one Onlook did not write offers Replace', () => {
    expect(agentAppView(row({ entry: 'stale' }), QUIET)).toMatchObject({ status: 'stale', action: 'reconnect', secondary: 'remove' });
    expect(agentAppView(row({ entry: 'foreign' }), QUIET)).toMatchObject({ status: 'taken', action: 'replace' });
    expect(agentAppView(row(), { ...QUIET, failures: { 'claude-code': 'foreign' } })).toMatchObject({ status: 'taken', action: 'replace' });
  });

  test('an app uninstalled with Onlook still in its settings offers Remove, never Connected, unless Remove needs the app', () => {
    for (const entry of ['current', 'stale'] as const) {
      const left = row({ id: 'codex', entry, isInstalled: false, blocker: 'not-installed' });
      expect(agentAppView(left, { ...QUIET, signIns: SIGNED_IN })).toEqual({ id: 'codex', status: 'leftover', action: 'remove', isBusy: false });
      expect(agentAppView({ ...left, id: 'claude-code', canRemove: false }, { ...QUIET, signIns: SIGNED_IN })).toEqual({ id: 'claude-code', status: 'not-installed', action: 'get', isBusy: false });
    }
  });

  test('a sign-in that ended without signing in offers the setup help in Claude Code, another sign-in in ChatGPT Codex, and Remove in both', () => {
    const failed = { ...QUIET, failures: { 'claude-code': 'sign-in' as const, codex: 'sign-in' as const }, signIns: { 'claude-code': 'signed-out' as const, codex: 'signed-out' as const } };
    expect(agentAppView(row({ entry: 'current' }), failed)).toMatchObject({ status: 'sign-in-failed', tone: 'attention', action: 'help', secondary: 'remove' });
    expect(agentAppView(row({ id: 'codex', entry: 'current' }), failed)).toMatchObject({ status: 'sign-in-failed', tone: 'attention', action: 'sign-in-again', secondary: 'remove' });
    expect(agentAppView(row({ entry: 'current' }), { ...failed, signIns: { 'claude-code': 'signed-in' } })).toMatchObject({ status: 'connected' });
  });

  test('a row whose prompt was just copied says so, and no other row does', () => {
    expect(agentAppView(row({ entry: 'current' }), { ...QUIET, copied: 'claude-code' }).isCopied).toBe(true);
    expect(agentAppView(row({ id: 'codex', entry: 'current' }), { ...QUIET, copied: 'claude-code' }).isCopied).toBeUndefined();
  });

  test('a failed change offers Try again, and the prompt where the server is not set up', () => {
    expect(agentAppView(row(), { ...QUIET, failures: { 'claude-code': 'cli-failed' } })).toMatchObject({ status: 'failed', action: 'retry', secondary: 'copy-prompt' });
    expect(agentAppView(row({ entry: 'stale' }), { ...QUIET, failures: { 'claude-code': 'cli-failed' } })).toMatchObject({ status: 'failed', action: 'retry', secondary: 'remove' });
    expect(agentAppView(row({ id: 'claude-desktop' }), { ...QUIET, failures: { 'claude-desktop': 'not-kept' } }).secondary).toBeUndefined();
    expect(agentAppView(row({ entry: 'unreadable' }), QUIET)).toMatchObject({ status: 'failed', action: 'retry' });
  });
});

test('the app connected here last leads, before apps that were connected already', () => {
  const rows = [row({ id: 'claude-code', entry: 'current' }), row({ id: 'codex', entry: 'current' }), row({ id: 'claude-desktop', entry: 'current' })];
  expect(connectedAgentApps({ isCloudOn: true, rows, signIns: SIGNED_IN, connectedHere: ['codex', 'claude-desktop'] })).toEqual(['claude-desktop', 'codex', 'claude-code']);
  expect(connectedAgentApps({ isCloudOn: true, rows: [row({ entry: 'stale' })], signIns: SIGNED_IN, connectedHere: ['claude-code'] })).toEqual([]);
});

test('an app set up but not signed in is not connected', () => {
  const rows = [row({ entry: 'current' })];
  expect(connectedAgentApps({ isCloudOn: true, rows, signIns: {}, connectedHere: ['claude-code'] })).toEqual([]);
  expect(connectedAgentApps({ isCloudOn: true, rows, signIns: { 'claude-code': 'signed-out' }, connectedHere: [] })).toEqual([]);
  expect(showsAskYourAgent({ isCloudOn: true, hasSubscription: false, rows, signIns: { 'claude-code': 'signed-out' }, connectedHere: [], arrived: [], hasAnyCalled: false })).toBe(false);
});

describe('Antigravity, which Onlook no longer sets up', () => {
  const antigravity = (over: Partial<AgentAppRow> = {}): AgentAppRow => row({ id: 'antigravity', canConnect: false, ...over });

  test('shows only while an earlier setup’s entry is there to remove', () => {
    expect(shownAgentApps([antigravity()], true)).toEqual([]);
    expect(shownAgentApps([antigravity({ entry: 'foreign' })], true)).toEqual([]);
    expect(shownAgentApps([antigravity({ entry: 'current' }), antigravity({ entry: 'stale' })], true)).toHaveLength(2);
    expect(shownAgentApps([antigravity({ entry: 'current' })], false)).toEqual([]);
  });

  test('offers Remove alone: connected while it is signed in, leftover otherwise, never Sign in, Reconnect or Retry', () => {
    expect(agentAppView(antigravity({ entry: 'current' }), { ...QUIET, signIns: { antigravity: 'signed-in' } })).toEqual({ id: 'antigravity', status: 'connected', tone: 'done', action: 'remove', isBusy: false });
    expect(agentAppView(antigravity({ entry: 'current' }), { ...QUIET, signIns: { antigravity: 'signed-out' } })).toEqual({ id: 'antigravity', status: 'leftover', action: 'remove', isBusy: false });
    expect(agentAppView(antigravity({ entry: 'stale' }), QUIET)).toEqual({ id: 'antigravity', status: 'leftover', action: 'remove', isBusy: false });
    expect(agentAppView(antigravity({ entry: 'current' }), { ...QUIET, failures: { antigravity: 'unreadable' } })).toMatchObject({ action: 'remove' });
    expect(agentAppView(antigravity({ entry: 'current' }), { ...QUIET, failures: { antigravity: 'unreadable' } }).secondary).toBeUndefined();
  });

  test('signed in, it still lets the agents step continue while hosted MCP is on', () => {
    const facts = { rows: [antigravity({ entry: 'current' })], signIns: { antigravity: 'signed-in' as const }, connectedHere: [], arrived: [], hasAnyCalled: false };
    expect(hasAgentApp({ ...facts, isCloudOn: true })).toBe(true);
    expect(hasAgentApp({ ...facts, isCloudOn: false })).toBe(false);
  });
});

describe('"Ask your agent" in place of the first project', () => {
  const none = { rows: [row()], signIns: SIGNED_IN, connectedHere: [], arrived: [], hasAnyCalled: false };
  test('shows with an agent app set up and signed in, and no subscription', () => {
    expect(showsAskYourAgent({ isCloudOn: true, hasSubscription: false, ...none, rows: [row({ entry: 'current' })] })).toBe(true);
    expect(showsAskYourAgent({ isCloudOn: true, hasSubscription: true, ...none, rows: [row({ entry: 'current' })] })).toBe(false);
  });

  test('an agent Onlook set nothing up for counts once it has called', () => {
    expect(showsAskYourAgent({ isCloudOn: true, hasSubscription: false, ...none })).toBe(false);
    expect(showsAskYourAgent({ isCloudOn: true, hasSubscription: false, ...none, hasAnyCalled: true })).toBe(true);
  });
});

test('an app set up but not installed unlocks neither Continue nor "Ask your agent"', () => {
  const later = [row({ id: 'claude-desktop', entry: 'current', isInstalled: false })];
  expect(connectedAgentApps({ isCloudOn: true, rows: later, signIns: SIGNED_IN, connectedHere: ['claude-desktop'] })).toEqual([]);
  expect(showsAskYourAgent({ isCloudOn: true, hasSubscription: false, rows: later, signIns: SIGNED_IN, connectedHere: ['claude-desktop'], arrived: [], hasAnyCalled: false })).toBe(false);
});

describe('the rows the dialog shows', () => {
  afterEach(() => {
    useAgentAppsStore.setState({ rows: [], busy: [], connecting: [], failures: {}, signIns: {}, connectedHere: [], entryPoint: null });
  });

  test('a Connect whose own sign-in is still running reads as connecting, not as a sign-in left to the person, until that sign-in ends', async () => {
    let signIn: 'pending' | 'signed-in' | 'signed-out' = 'pending';
    installBridge({ telemetryEvent: () => {}, agentAppsConnect: async () => ({ ok: true, row: row({ entry: 'current' }) }), agentAppsCheck: async () => signIn });
    const view = () => { const state = useAgentAppsStore.getState(); return agentAppView(state.rows[0]!, state); };
    useAgentAppsStore.setState({ rows: [row()] });
    await connectAgentApp('claude-code');
    expect(view()).toMatchObject({ status: 'signing-in', action: 'connect', isBusy: true });
    expect(view().secondary).toBeUndefined();
    signIn = 'signed-in';
    await noteSignInEnded({ id: 'claude-code', isSignedIn: true });
    expect(view()).toMatchObject({ status: 'connected', action: 'remove', isBusy: false });

    signIn = 'pending';
    useAgentAppsStore.setState({ rows: [row()], signIns: {} });
    await connectAgentApp('claude-code');
    signIn = 'signed-out';
    await noteSignInEnded({ id: 'claude-code', isSignedIn: false, cause: 'exited' });
    expect(view()).toMatchObject({ status: 'sign-in-failed', isBusy: false });
  });

  test('a Connect whose sign-in ended keeps reading as connecting until the check after it answers', async () => {
    for (const isSignedIn of [true, false]) {
      const recheck = deferred<'signed-in' | 'signed-out'>();
      let checks = 0;
      installBridge({ telemetryEvent: () => {}, agentAppsConnect: async () => ({ ok: true, row: row({ entry: 'current' }) }), agentAppsCheck: () => (++checks === 1 ? Promise.resolve('pending' as const) : recheck.promise) });
      const view = () => { const state = useAgentAppsStore.getState(); return agentAppView(state.rows[0]!, state); };
      useAgentAppsStore.setState({ rows: [row()], signIns: {}, failures: {}, connecting: [] });
      await connectAgentApp('claude-code');
      const ended = noteSignInEnded(isSignedIn ? { id: 'claude-code', isSignedIn } : { id: 'claude-code', isSignedIn, cause: 'exited' });
      await Promise.resolve();
      expect(view()).toMatchObject({ status: 'signing-in', action: 'connect', isBusy: true });
      recheck.settle(isSignedIn ? 'signed-in' : 'signed-out');
      await ended;
      expect(view()).toMatchObject(isSignedIn ? { status: 'connected', isBusy: false } : { status: 'sign-in-failed', isBusy: false });
    }
  });

  test('a sign-in started from Sign in, not Connect, still reads as waiting on the person', async () => {
    installBridge({ telemetryEvent: () => {}, agentAppsSignIn: async () => ({ ok: true, row: row({ entry: 'current' }) }), agentAppsCheck: async () => 'pending' });
    useAgentAppsStore.setState({ rows: [row({ entry: 'current' })], signIns: { 'claude-code': 'signed-out' } });
    await signInAgentApp('claude-code');
    const state = useAgentAppsStore.getState();
    expect(agentAppView(state.rows[0]!, state)).toMatchObject({ status: 'signing-in', action: 'sign-in-again', isBusy: false });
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
    const rows = [row({ entry: 'current' }), row({ id: 'codex', entry: 'current' }), row({ id: 'claude-desktop', entry: 'current' })];
    useAgentAppsStore.setState({ isPrimed: true, rows, signIns: { 'claude-code': 'signed-in' } });
    await refreshOnReturn(1_000_000);
    expect(asked).toEqual(['codex']);
  });

  test('coming back to Onlook while a setup surface shows an app not installed reads the list again, so an app installed meanwhile offers Connect', async () => {
    let installed = false;
    installBridge({ telemetryEvent: () => {}, agentAppsCheck: async () => 'unknown', agentAppsList: async () => ({ rows: [row({ id: 'codex', isInstalled: installed, ...(installed ? {} : { blocker: 'not-installed' as const }) })], connectionFile: 'mcp.json' }) });
    useAgentAppsStore.setState({ isPrimed: true, entryPoint: 'settings', rows: [row({ id: 'codex', isInstalled: false, blocker: 'not-installed' })], signIns: {} });
    installed = true;
    await refreshOnReturn(1_500_000);
    const [codex] = useAgentAppsStore.getState().rows;
    expect(agentAppView(codex!, QUIET)).toMatchObject({ status: 'installed', action: 'connect' });
    useAgentAppsStore.setState({ entryPoint: null, rows: [] });
  });

  test('reading the list again on return asks only the apps set up and not signed in, as any return does', async () => {
    const asked: string[] = [];
    let lists = 0;
    const listed = [row({ entry: 'current', isInstalled: false, blocker: 'not-installed' }), row({ id: 'codex', entry: 'current' }), row({ id: 'claude-desktop', entry: 'current' })];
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

  test('coming back to Onlook while a setup surface shows rereads the account’s grants while the loaded list has none for Claude chat', async () => {
    let lists = 0;
    installBridge({ telemetryEvent: () => {}, agentAccessList: async () => { lists += 1; return { status: 'ok', grants: [] }; } });
    useAgentAppsStore.setState({ isPrimed: true, entryPoint: null, rows: [row({ id: 'claude-desktop', entry: 'current' })], signIns: { 'claude-desktop': 'signed-in' }, claudeChatGrant: 'none' });
    await refreshOnReturn(2_900_000);
    expect(lists).toBe(0);
    useAgentAppsStore.setState({ entryPoint: 'settings' });
    await refreshOnReturn(3_000_000);
    expect(lists).toBe(1);
    useAgentAppsStore.setState({ claudeChatGrant: 'granted' });
    await refreshOnReturn(3_100_000);
    expect(lists).toBe(1);
    useAgentAppsStore.setState({ claudeChatGrant: 'unknown', rows: [], signIns: {} });
    hideAgentAccess();
  });

  test('a sign-in that ended asks that app again, and asks nothing for an app with no current entry', async () => {
    const asked: string[] = [];
    installBridge({ telemetryEvent: () => {}, agentAppsCheck: async (id) => { asked.push(id); return 'signed-in'; } });
    useAgentAppsStore.setState({ rows: [row({ entry: 'current' }), row({ id: 'codex' })], signIns: { 'claude-code': 'pending' } });
    await noteSignInEnded({ id: 'claude-code', isSignedIn: true });
    await noteSignInEnded({ id: 'codex', isSignedIn: false, cause: 'exited' });
    expect(asked).toEqual(['claude-code']);
    expect(useAgentAppsStore.getState().signIns['claude-code']).toBe('signed-in');
    expect(useAgentAppsStore.getState().failures).toEqual({});
  });

  test('a sign-in that ended without signing in says so, and one that signs in later clears it', async () => {
    const steps: unknown[] = [];
    installBridge({ telemetryEvent: (event) => { steps.push(event.properties); }, agentAppsCheck: async () => 'signed-out' });
    useAgentAppsStore.setState({ rows: [row({ entry: 'current' })], entryPoint: 'settings' });
    await noteSignInEnded({ id: 'claude-code', isSignedIn: false, cause: 'exited' });
    expect(useAgentAppsStore.getState().failures['claude-code']).toBe('sign-in');
    expect(steps).toContainEqual(expect.objectContaining({ step: 'sign_in_failed', client_kind: 'claude-code', error_class: 'sign_in_exited' }));
    await noteSignInEnded({ id: 'claude-code', isSignedIn: true });
    expect(useAgentAppsStore.getState().failures['claude-code']).toBeUndefined();
  });

  test('a sign-in heard failing before its own Sign in answered still reads failed', async () => {
    const answer = deferred<AgentAppResult>();
    installBridge({ telemetryEvent: () => {}, agentAppsSignIn: () => answer.promise, agentAppsCheck: async () => 'signed-out' });
    useAgentAppsStore.setState({ rows: [row({ entry: 'current' })], failures: { 'claude-code': 'sign-in' } });
    const pressed = signInAgentApp('claude-code');
    await settle();
    await noteSignInEnded({ id: 'claude-code', isSignedIn: false, cause: 'exited' });
    answer.settle({ ok: true, row: row({ entry: 'current' }) });
    await pressed;
    expect(useAgentAppsStore.getState().failures['claude-code']).toBe('sign-in');
  });

  test('a sign-in heard failing before its Sign in answered is reported after it started, with why it ended', async () => {
    const answer = deferred<AgentAppResult>();
    const steps: unknown[] = [];
    installBridge({ telemetryEvent: (event) => { steps.push(event.properties); }, agentAppsSignIn: () => answer.promise, agentAppsCheck: async () => 'signed-out' });
    useAgentAppsStore.setState({ rows: [row({ entry: 'current' })], entryPoint: 'settings' });
    const pressed = signInAgentApp('claude-code');
    await settle();
    await noteSignInEnded({ id: 'claude-code', isSignedIn: false, cause: 'timed-out' });
    answer.settle({ ok: true, row: row({ entry: 'current' }) });
    await pressed;
    await settle();
    expect(steps.map((step) => (step as { step: string; error_class?: string })).filter((step) => step.step.startsWith('sign_in'))).toEqual([
      expect.objectContaining({ step: 'sign_in_started' }),
      expect.objectContaining({ step: 'sign_in_failed', error_class: 'sign_in_timed_out' }),
    ]);
  });

  test('a failed sign-in is forgotten once the list reads its app no longer set up', async () => {
    let listed = [row({ entry: 'current' })];
    installBridge({ telemetryEvent: () => {}, agentAppsCheck: async () => 'signed-out', agentAppsList: async () => ({ rows: listed, connectionFile: 'mcp.json' }) });
    await refreshAgentApps();
    await noteSignInEnded({ id: 'claude-code', isSignedIn: false, cause: 'exited' });
    expect(useAgentAppsStore.getState().failures['claude-code']).toBe('sign-in');
    listed = [row({ entry: 'stale' })];
    await refreshAgentApps();
    expect(useAgentAppsStore.getState().failures['claude-code']).toBeUndefined();
    expect(agentAppView(useAgentAppsStore.getState().rows[0]!, useAgentAppsStore.getState()).status).toBe('stale');
  });

  test('a failure from before Sign in was pressed is cleared by it', async () => {
    installBridge({ telemetryEvent: () => {}, agentAppsSignIn: async () => ({ ok: true, row: row({ entry: 'current' }) }), agentAppsCheck: async () => 'pending' });
    useAgentAppsStore.setState({ rows: [row({ entry: 'current' })] });
    await noteSignInEnded({ id: 'claude-code', isSignedIn: false, cause: 'exited' });
    await signInAgentApp('claude-code');
    expect(useAgentAppsStore.getState().failures['claude-code']).toBeUndefined();
  });

  test('a copied prompt reads as copied, then as before', async () => {
    installBridge({ telemetryEvent: () => {} });
    noteCopied('codex', 5);
    expect(useAgentAppsStore.getState().copied).toBe('codex');
    await new Promise((resolve) => { setTimeout(resolve, 10); });
    expect(useAgentAppsStore.getState().copied).toBeNull();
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
    const before = row({ id: 'codex' });
    const after = row({ id: 'codex', entry: 'current' });
    let answerList: (snapshot: AgentAppsSnapshot) => void = () => undefined;
    installBridge({
      telemetryEvent: () => {},
      agentAppsList: () => new Promise<AgentAppsSnapshot>((resolve) => { answerList = resolve; }),
      agentAppsConnect: async (): Promise<AgentAppResult> => ({ ok: true, row: after }),
    });
    useAgentAppsStore.setState({ rows: [before] });
    const listed = refreshAgentApps();
    await connectAgentApp('codex');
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
    let answer: AgentAppResult = { ok: false, failure: 'unreadable', row: row({ id: 'codex', entry: 'unreadable' }) };
    installBridge({
      telemetryEvent: () => {},
      agentAppsConnect: async () => answer,
      settingsResolveAgentSetupCard: async (): Promise<SettingsState> => { resolves += 1; return { agentSetupCardResolved: true }; },
    });
    useAgentAppsStore.setState({ entryPoint: 'onboarding' });
    await connectAgentApp('codex');
    expect(resolves).toBe(0);
    answer = { ok: true, row: row({ id: 'codex', entry: 'current' }) };
    await connectAgentApp('codex');
    expect(resolves).toBe(1);
    expect(useSettingsStore.getState().agentSetupCardResolved).toBe(true);
  });
});

describe('Claude chat signed in through the account', () => {
  const claudeAi = { clientId: 'https://claude.ai/oauth/client', kind: 'claude-ai' as const, name: 'Claude', lastUsedAt: null };
  const chat = (over: Partial<AgentAppRow> = {}): AgentAppRow => row({ id: 'claude-desktop', ...over });

  afterEach(() => {
    useAgentAppsStore.setState({ claudeChatGrant: 'unknown', rows: [] });
    useAgentAccessStore.setState({ phase: 'hidden', grants: [] });
  });

  test('a grant reads Connected with Remove, whatever this computer recorded', () => {
    for (const entry of ['none', 'current', 'stale'] as const) {
      expect(agentAppView(chat({ entry }), { ...QUIET, signIns: { 'claude-desktop': 'signed-out' }, claudeChatGrant: 'granted' })).toEqual({ id: 'claude-desktop', status: 'connected', tone: 'done', action: 'remove', isBusy: false });
    }
    expect(setUpAgentApps({ isCloudOn: true, rows: [chat()], signIns: {}, claudeChatGrant: 'granted' })).toEqual(['claude-desktop']);
  });

  test('with hosted MCP off, a Claude chat grant or connector left from before does not count as set up', () => {
    const left = { rows: [chat({ entry: 'current' })], signIns: { 'claude-desktop': 'signed-in' as const }, claudeChatGrant: 'granted' as const, connectedHere: [], arrived: [], hasAnyCalled: false };
    expect(setUpAgentApps({ ...left, isCloudOn: false })).toEqual([]);
    expect(hasAgentApp({ ...left, isCloudOn: false })).toBe(false);
    expect(showsAskYourAgent({ ...left, hasSubscription: false, isCloudOn: false })).toBe(false);
    expect(hasAgentApp({ ...left, isCloudOn: true })).toBe(true);
  });

  test('a grant speaks only for Claude chat, never for an app set up on this computer', () => {
    expect(agentAppView(row(), { ...QUIET, claudeChatGrant: 'granted' })).toMatchObject({ status: 'installed', action: 'connect' });
    noteAccountGrants({ phase: 'ready', grants: [{ ...claudeAi, kind: 'claude-code' }, { ...claudeAi, kind: 'codex' }] });
    expect(useAgentAppsStore.getState().claudeChatGrant).toBe('none');
    noteAccountGrants({ phase: 'ready', grants: [claudeAi] });
    expect(useAgentAppsStore.getState().claudeChatGrant).toBe('granted');
  });

  test('once the account’s list has loaded without Claude chat’s grant, this computer having heard it no longer reads Connected', () => {
    const heard = { ...QUIET, signIns: { 'claude-desktop': 'signed-in' as const } };
    expect(agentAppView(chat({ entry: 'current' }), { ...heard, claudeChatGrant: 'unknown' })).toMatchObject({ status: 'connected', tone: 'done' });
    expect(agentAppView(chat({ entry: 'current' }), { ...heard, claudeChatGrant: 'none' })).toMatchObject({ status: 'signed-out', action: 'sign-in', secondary: 'remove' });
    expect(setUpAgentApps({ isCloudOn: true, rows: [chat({ entry: 'current' })], ...heard, claudeChatGrant: 'none' })).toEqual([]);
    noteAccountGrants({ phase: 'loading', grants: [] });
    expect(useAgentAppsStore.getState().claudeChatGrant).toBe('checking');
    noteAccountGrants({ phase: 'failed', grants: [] });
    expect(useAgentAppsStore.getState().claudeChatGrant).toBe('unknown');
  });

  test('Claude chat reaching Onlook rereads the account’s grants until one is there', async () => {
    let lists = 0;
    let activity: (event: { id: 'claude-desktop'; what: 'called' }) => void = () => {};
    installBridge({
      telemetryEvent: () => {},
      agentAccessList: async () => { lists += 1; return { status: 'ok', grants: lists === 1 ? [] : [claudeAi] }; },
      onAgentAppActivity: (listener) => { activity = listener; return () => {}; },
      onAgentAppSignInEnded: () => () => {},
      onAgentSignInsChanged: () => () => {},
    });
    const stop = subscribeToAgentApps();
    activity({ id: 'claude-desktop', what: 'called' });
    await settle();
    expect(lists).toBe(0);
    await loadAgentAccess();
    expect(useAgentAppsStore.getState().claudeChatGrant).toBe('none');
    activity({ id: 'claude-desktop', what: 'called' });
    await settle();
    expect(useAgentAppsStore.getState().claudeChatGrant).toBe('granted');
    activity({ id: 'claude-desktop', what: 'called' });
    await settle();
    expect(lists).toBe(2);
    stop();
  });

  test('only a watch reads the account’s grants, and signing out of Onlook clears Claude chat’s', async () => {
    let lists = 0;
    let account: (state: OnlookState) => void = () => {};
    installBridge({
      telemetryEvent: () => {},
      agentAppsList: async () => ({ rows: [chat({ entry: 'current' })], connectionFile: 'mcp.json' }),
      agentAppsCheck: async () => 'signed-in',
      agentAccessList: async () => {
        lists += 1;
        return { status: 'ok', grants: [claudeAi] };
      },
      onAgentAppActivity: () => () => {},
      onAgentAppSignInEnded: () => () => {},
      onAgentSignInsChanged: () => () => {},
      onOnlookState: (listener) => { account = listener; return () => {}; },
      onlookState: async () => onlook({ revision: 1, session: 'signed-in' }),
    });
    const stop = subscribeToAgentApps();
    await refreshAgentApps();
    for (const at of [4_000_000, 4_100_000, 4_200_000]) await refreshOnReturn(at);
    await settle();
    expect(lists).toBe(0);
    const unwatch = watchAgentAccess();
    await settle();
    expect(lists).toBe(1);
    expect(useAgentAppsStore.getState().claudeChatGrant).toBe('granted');
    account(onlook({ revision: 2, session: 'signed-out' }));
    expect(useAgentAppsStore.getState().claudeChatGrant).toBe('unknown');
    unwatch();
    stop();
  });
});

describe('removing Claude chat signed in through the account', () => {
  const claudeAi = { clientId: 'https://claude.ai/oauth/client', kind: 'claude-ai' as const, name: 'Claude', lastUsedAt: null };
  const codexGrant = { clientId: 'https://chatgpt.com/oauth/codex/client.json', kind: 'codex' as const, name: 'Codex', lastUsedAt: null };
  const chat = row({ id: 'claude-desktop' });
  const removed: AgentAppResult = { ok: true, row: chat };
  const shown = (): ReturnType<typeof agentAppView> => agentAppView(chat, useAgentAppsStore.getState());

  afterEach(() => {
    useAgentAppsStore.setState({ rows: [], busy: [], failures: {}, signIns: {}, claudeChatGrant: 'unknown', isClaudeChatRevokeFailed: false, entryPoint: null });
    useAgentAccessStore.setState({ phase: 'hidden', grants: [], revoking: null, revokeFailed: null });
  });

  function granted(): void {
    useAgentAppsStore.setState({ rows: [chat], claudeChatGrant: 'granted' });
    useAgentAccessStore.setState({ phase: 'ready', grants: [codexGrant, claudeAi] });
  }

  test('revokes Claude’s grant first, then removes here, and the row no longer reads connected', async () => {
    const order: string[] = [];
    installBridge({
      telemetryEvent: () => {},
      agentAccessRevoke: async (clientId) => {
        order.push(`revoke ${String(clientId)}`);
      },
      agentAppsRemove: async (request) => {
        order.push(`remove ${request.id}${request.wasRevoked === true ? ' after revoke' : ''}`);
        return removed;
      },
    });
    granted();
    await removeAgentApp('claude-desktop');
    expect(order).toEqual([`revoke ${claudeAi.clientId}`, 'remove claude-desktop after revoke']);
    expect(useAgentAccessStore.getState().grants).toEqual([codexGrant]);
    expect(shown()).toMatchObject({ status: 'installed', action: 'connect' });
  });

  test('a remove before the account’s list is read reads it first, and one that can’t be read leaves a Claude chat heard here as it was', async () => {
    const order: string[] = [];
    let isListDown = true;
    installBridge({
      telemetryEvent: () => {},
      agentAccessList: async () => {
        if (isListDown) throw new Error('offline');
        return { status: 'ok', grants: [claudeAi] };
      },
      agentAccessRevoke: async (clientId) => {
        order.push(`revoke ${String(clientId)}`);
      },
      agentAppsRemove: async (request) => {
        order.push(`remove ${request.id}${request.wasRevoked === true ? ' after revoke' : ''}`);
        return removed;
      },
    });
    hideAgentAccess();
    const heard = row({ id: 'claude-desktop', entry: 'current' });
    useAgentAppsStore.setState({ rows: [heard], signIns: { 'claude-desktop': 'signed-in' } });
    await removeAgentApp('claude-desktop');
    expect(order).toEqual([]);
    expect(agentAppView(heard, useAgentAppsStore.getState())).toMatchObject({ status: 'connected', action: 'remove' });
    isListDown = false;
    await removeAgentApp('claude-desktop');
    expect(order).toEqual([`revoke ${claudeAi.clientId}`, 'remove claude-desktop after revoke']);
  });

  test('a revoke that fails removes nothing here, says so, and keeps Remove', async () => {
    const order: string[] = [];
    installBridge({
      telemetryEvent: () => {},
      agentAccessRevoke: async () => {
        throw new Error('offline');
      },
      agentAppsRemove: async (request) => {
        order.push(`remove ${request.id}`);
        return removed;
      },
    });
    granted();
    await removeAgentApp('claude-desktop');
    expect(order).toEqual([]);
    expect(shown()).toEqual({ id: 'claude-desktop', status: 'access-kept', tone: 'attention', action: 'remove', isBusy: false });
  });

  test('a revoke the cloud finishes after the last surface closed still removes Claude chat here', async () => {
    const answer = deferred<void>();
    const removes: string[] = [];
    installBridge({
      telemetryEvent: () => {},
      agentAccessRevoke: () => answer.promise,
      agentAppsRemove: async (request) => {
        removes.push(`${request.id}${request.wasRevoked === true ? ' after revoke' : ''}`);
        return removed;
      },
    });
    granted();
    const removing = removeAgentApp('claude-desktop');
    await settle();
    hideAgentAccess();
    answer.settle();
    await removing;
    expect(removes).toEqual(['claude-desktop after revoke']);
    expect(useAgentAppsStore.getState().isClaudeChatRevokeFailed).toBe(false);
  });

  test('a revoke that succeeds and a remove here that fails leave Claude chat reading not connected', async () => {
    installBridge({
      telemetryEvent: () => {},
      agentAccessRevoke: async () => {},
      agentAppsRemove: async () => { throw new Error('ipc'); },
      agentAppsCheck: async () => 'signed-in',
    });
    granted();
    const left = { ...chat, entry: 'current' as const };
    useAgentAppsStore.setState({ rows: [left], signIns: { 'claude-desktop': 'signed-in' } });
    await removeAgentApp('claude-desktop');
    expect(agentAppView(left, useAgentAppsStore.getState())).toMatchObject({ status: 'signed-out' });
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

describe('signing an agent out of the account', () => {
  afterEach(() => {
    useAgentAppsStore.setState({ rows: [], busy: [], signingOut: [], failures: {}, connectedHere: [], entryPoint: null });
    useAgentAccessStore.setState({ grants: [], revoking: null, revokeFailed: null });
  });

  test('a Sign out pressed while an app is changing waits its turn, and a second press on it adds nothing', async () => {
    const calls: string[] = [];
    let finishConnect: () => void = () => {};
    installBridge({
      telemetryEvent: () => {},
      agentAppsCheck: async () => 'signed-out',
      agentAppsConnect: async ({ id }) => {
        calls.push('connect');
        await new Promise<void>((resolve) => { finishConnect = resolve; });
        return { ok: true, row: row({ id, entry: 'current' }) };
      },
      agentAccessRevoke: async (clientId) => { calls.push(`revoke ${clientId}`); },
    });
    const connect = connectAgentApp('codex');
    const signOut = signOutAgent('codex-elsewhere');
    expect(await signOutAgent('codex-elsewhere')).toBe(false);
    await settle();
    expect(useAgentAppsStore.getState().signingOut).toEqual(['codex-elsewhere']);
    expect(calls).toEqual(['connect']);
    finishConnect();
    await connect;
    expect(await signOut).toBe(true);
    expect(calls).toEqual(['connect', 'revoke codex-elsewhere']);
    expect(useAgentAppsStore.getState().signingOut).toEqual([]);
  });
});

describe('the apps the local server approved', () => {
  test('are read when the list is, again when main says they changed, and a Remove reads them back', async () => {
    const approvals = [{ clientId: 'local-a', name: 'Zed', isSelfNamed: true, approvedAt: 1 }];
    let heard = (): void => undefined;
    const revoked: string[] = [];
    installBridge({
      agentAppsList: async () => ({ rows: [], connectionFile: 'mcp.json', localUrl: 'http://127.0.0.1:47820/mcp' }),
      agentSignInsList: async () => approvals.filter((item) => !revoked.includes(item.clientId)),
      agentSignInsRevoke: async (clientId: string) => {
        revoked.push(clientId);
        return true;
      },
      telemetryEvent: () => {},
      onAgentAppActivity: () => () => {},
      onAgentAppSignInEnded: () => () => {},
      onAgentSignInsChanged: (listener: () => void) => {
        heard = listener;
        return () => {};
      },
    });
    const stop = subscribeToAgentApps();
    try {
      await refreshAgentApps();
      await loadLocalSignIns();
      expect(useAgentAppsStore.getState().localSignIns.map((item) => item.clientId)).toEqual(['local-a']);
      await removeLocalSignIn('local-a');
      expect(revoked).toEqual(['local-a']);
      expect(useAgentAppsStore.getState().localSignIns).toEqual([]);
      approvals.push({ clientId: 'local-b', name: 'Cursor', isSelfNamed: true, approvedAt: 2 });
      heard();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(useAgentAppsStore.getState().localSignIns.map((item) => item.clientId)).toEqual(['local-b']);
    } finally {
      stop();
      useAgentAppsStore.setState({ localSignIns: [] });
    }
  });
});
