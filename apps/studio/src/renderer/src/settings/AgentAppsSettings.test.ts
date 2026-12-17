import '../testing/dom.js';
import { afterEach, expect, setSystemTime, test } from 'bun:test';
import type { AgentAccessList, AgentAppActivity, AgentAppRow, RendererTelemetryEvent, StudioBridge } from '@studio/events';
import { deferred, installBridge } from '../testing/bridge.js';
import { mountHook } from '../testing/mountHook.js';
import { t } from '@studio/i18n';
import { useAgentAppRows, useOtherAgentRows } from '../agent/agentAppRows.js';
import { hideAgentAccess, lastUsedText, useAgentAccessStore } from '../agent/agentAccess.js';
import { connectAgentApp, noteSignInEnded, refreshAgentApps, removeAgentApp, reportSetupStep, subscribeToAgentApps, useAgentAppsStore } from '../agent/agentApps.js';
import { seedFlags } from '../flags/store.js';
import { useSettingsAgentSetupSurface } from './AgentAppsSettings.js';
import { closeSettings, openSettings, resetSettingsDialogForTesting } from './settingsDialogStore.js';

afterEach(() => {
  setSystemTime();
  seedFlags();
  hideAgentAccess();
  resetSettingsDialogForTesting();
  useAgentAppsStore.setState({ entryPoint: null, rows: [], signIns: {}, failures: {}, arrived: [], connectedHere: [], connecting: [], isPrimed: false });
});

const openedFrom = async (open: () => void): Promise<unknown[]> => {
  const sent: RendererTelemetryEvent[] = [];
  installBridge({ telemetryEvent: (event) => { sent.push(event); }, onOnlookState: () => () => {}, onlookState: () => new Promise(() => {}), agentAppsList: async () => ({ rows: [], connectionFile: 'mcp.json' }) });
  open();
  const hook = await mountHook(() => useSettingsAgentSetupSurface(), undefined);
  await hook.unmount();
  return sent.flatMap((event) => event.event === 'outside_agent_setup_step' && event.properties.step === 'opened' ? [event.properties.entry_point] : []);
};

test('Settings opened from the Projects screen card reports its agent setup as opened from the Projects screen', async () => {
  expect(await openedFrom(() => openSettings('agent-setup-card', 'agent-apps'))).toEqual(['projects']);
});

test('Settings opened any other way reports its agent setup as opened from Settings', async () => {
  expect(await openedFrom(() => openSettings('menu'))).toEqual(['settings']);
});

const stepsIn = (sent: readonly RendererTelemetryEvent[]): string[] => sent.flatMap((event) => event.event === 'outside_agent_setup_step' ? [`${event.properties.step}:${event.properties.entry_point}`] : []);

test('a tab holding Settings closed reports no setup and reads no apps; each open reports once and reads once', async () => {
  const sent: RendererTelemetryEvent[] = [];
  const reads: string[] = [];
  installBridge({
    telemetryEvent: (event) => { sent.push(event); },
    onOnlookState: () => () => {},
    onlookState: () => { reads.push('account'); return new Promise(() => {}); },
    agentSignInsList: async () => { reads.push('sign-ins'); return []; },
    agentAppsList: async () => { reads.push('list'); return { rows: [{ id: 'codex', isInstalled: true, entry: 'current' }], connectionFile: 'mcp.json' }; },
    agentAppsCheck: async (id) => { reads.push(`check ${id}`); return 'signed-in'; },
  });
  const hook = await mountHook(() => useSettingsAgentSetupSurface(), undefined);
  expect(stepsIn(sent)).toEqual([]);
  expect(reads).toEqual([]);

  await hook.settle(() => openSettings('menu'));
  expect(stepsIn(sent)).toEqual(['opened:settings']);
  expect([...reads].sort()).toEqual(['account', 'check codex', 'list', 'sign-ins']);

  await hook.settle(() => closeSettings());
  await hook.settle(() => openSettings('agent-setup-card', 'agent-apps'));
  await hook.unmount();
  expect(stepsIn(sent)).toEqual(['opened:settings', 'closed:settings', 'opened:projects', 'closed:projects']);
});

const appsIn = (sent: readonly RendererTelemetryEvent[]): unknown[] => sent.flatMap((event) => (event.event === 'outside_agent_setup_apps_shown' ? [event.properties] : []));

test('each opening says once which apps it listed and how each stood, read before the person changed anything', async () => {
  const sent: RendererTelemetryEvent[] = [];
  const check = deferred<'signed-in'>();
  let codexCheck: () => Promise<'signed-in'> = async () => 'signed-in';
  installBridge({
    telemetryEvent: (event) => { sent.push(event); },
    onOnlookState: () => () => {},
    onlookState: () => new Promise(() => {}),
    agentSignInsList: async () => [],
    agentAppsList: async () => ({ rows: [{ id: 'claude-code', isInstalled: true, entry: 'none' }, { id: 'codex', isInstalled: true, entry: 'current' }, { id: 'claude-desktop', isInstalled: true, entry: 'none' }, { id: 'antigravity', isInstalled: false, entry: 'none', canConnect: false }], connectionFile: 'mcp.json', localUrl: 'http://127.0.0.1:1/mcp' }),
    agentAppsCheck: (id) => (id === 'codex' ? codexCheck() : Promise.resolve('signed-in')),
    agentAppsConnect: async () => ({ ok: true, row: { id: 'claude-code', isInstalled: true, entry: 'current' } }),
    settingsResolveAgentSetupCard: async () => ({ agentSetupCardResolved: true }),
  });
  const shown = { entry_point: 'settings', has_local_server: true, claude_code: 'installed', codex: 'connected', claude_desktop: 'not_listed', antigravity: 'not_listed' };
  const hook = await mountHook(() => useSettingsAgentSetupSurface(), undefined);
  expect(appsIn(sent)).toEqual([]);
  await hook.settle(() => openSettings('menu'));
  expect(appsIn(sent)).toEqual([shown]);
  await hook.settle(() => closeSettings());
  expect(appsIn(sent)).toEqual([shown]);

  sent.length = 0;
  useAgentAppsStore.setState({ signIns: {} });
  codexCheck = () => check.promise;
  await hook.settle(() => openSettings('menu'));
  expect(appsIn(sent)).toEqual([]);
  await hook.settle(() => connectAgentApp('claude-code'));
  await hook.settle(() => { check.settle('signed-in'); });
  await hook.unmount();
  expect(appsIn(sent)).toEqual([{ ...shown, codex: 'unknown' }]);
});

test('a setup started in Settings reports how it went after Settings closes, and an app nobody set up here reports nothing', async () => {
  const sent: RendererTelemetryEvent[] = [];
  const connecting = deferred<{ ok: true; row: { id: 'codex'; isInstalled: true; entry: 'current' } }>();
  let arrive: (activity: AgentAppActivity) => void = () => {};
  installBridge({
    telemetryEvent: (event) => { sent.push(event); },
    onOnlookState: () => () => {},
    onlookState: () => new Promise(() => {}),
    agentSignInsList: async () => [],
    agentAppsList: async () => ({ rows: [{ id: 'codex', isInstalled: true, entry: 'none' }], connectionFile: 'mcp.json' }),
    agentAppsConnect: () => connecting.promise,
    agentAppsCheck: async () => 'pending',
    settingsResolveAgentSetupCard: async () => ({ agentSetupCardResolved: true }),
    onAgentAppActivity: (listener) => { arrive = listener; return () => {}; },
    onAgentAppSignInEnded: () => () => {},
    onAgentSignInsChanged: () => () => {},
  });
  const stop = subscribeToAgentApps();
  const hook = await mountHook(() => useSettingsAgentSetupSurface(), undefined);
  try {
    await hook.settle(() => openSettings('menu'));
    const connected = connectAgentApp('codex');
    await hook.settle(() => closeSettings());
    await hook.settle(async () => {
      connecting.settle({ ok: true, row: { id: 'codex', isInstalled: true, entry: 'current' } });
      await connected;
      await noteSignInEnded({ id: 'codex', isSignedIn: false, cause: 'exited' });
      arrive({ id: 'antigravity', what: 'connected' });
      arrive({ id: 'codex', what: 'connected' });
    });
  } finally {
    await hook.unmount();
    stop();
  }
  expect(stepsIn(sent)).toEqual(['opened:settings', 'client_chosen:settings', 'closed:settings', 'config_written:settings', 'sign_in_failed:settings', 'connected:settings']);
});

test('an app in the list is not repeated below as a bare sign-in: its grant either says it is not this computer’s, or is left out', async () => {
  const grant = { clientId: 'codex-elsewhere', kind: 'codex', name: 'Codex', lastUsedAt: 0 } as const;
  useAgentAppsStore.setState({ rows: [{ id: 'codex', isInstalled: false, entry: 'none' }] });
  useAgentAccessStore.setState({ phase: 'ready', grants: [grant], loadedAt: 2 * 60 * 60_000, revoking: null, revokeFailed: null });
  const hook = await mountHook(() => ({ list: useAgentAppRows('local'), below: useOtherAgentRows() }), undefined);
  try {
    const listed = new Set(hook.current.list.map((row) => row.name));
    expect(listed.size).toBe(1);
    const lastUsed = lastUsedText(grant.lastUsedAt, 2 * 60 * 60_000);
    const repeated = hook.current.below.filter((row) => listed.has(row.name));
    expect(repeated.map((row) => row.status)).not.toContain(t(lastUsed.key, lastUsed.params));
  } finally {
    await hook.unmount();
    hideAgentAccess();
    useAgentAppsStore.setState({ rows: [] });
  }
});

/** Settings in one tab, hearing agents as the app does. */
async function settingsTab(rows: AgentAppRow[], over: Partial<StudioBridge> = {}) {
  const sent: RendererTelemetryEvent[] = [];
  let arrive: (activity: AgentAppActivity) => void = () => {};
  installBridge({
    telemetryEvent: (event) => { sent.push(event); },
    onOnlookState: () => () => {},
    onlookState: () => new Promise(() => {}),
    agentSignInsList: async () => [],
    agentAppsList: async () => ({ rows, connectionFile: 'mcp.json', localUrl: 'http://127.0.0.1:1/mcp' }),
    agentAppsCheck: async () => 'signed-in',
    onAgentAppActivity: (listener) => { arrive = listener; return () => {}; },
    onAgentAppSignInEnded: () => () => {},
    onAgentSignInsChanged: () => () => {},
    ...over,
  });
  const stop = subscribeToAgentApps();
  const hook = await mountHook(() => useSettingsAgentSetupSurface(), undefined);
  return { sent, hook, arrive: (activity: AgentAppActivity) => arrive(activity), end: async () => { await hook.unmount(); stop(); } };
}

const connectedIn = (sent: readonly RendererTelemetryEvent[]): unknown[] => sent.flatMap((event) => (event.event === 'outside_agent_setup_step' && event.properties.step === 'connected' ? [event.properties.client_kind] : []));

test('a copied prompt accounts for one app that was not set up, within the hour, and for none that already was', async () => {
  setSystemTime(new Date(Date.now() + 2 * 60 * 60_000));
  const rows: AgentAppRow[] = [{ id: 'claude-code', isInstalled: true, entry: 'current' }, { id: 'codex', isInstalled: true, entry: 'none' }, { id: 'antigravity', isInstalled: true, entry: 'none' }];
  const copyThenClose = async () => {
    const tab = await settingsTab(rows);
    await tab.hook.settle(() => openSettings('menu'));
    reportSetupStep('prompt_copied');
    await tab.hook.settle(() => closeSettings());
    return tab;
  };
  const tab = await copyThenClose();
  tab.arrive({ id: 'claude-code', what: 'connected' });
  expect(connectedIn(tab.sent)).toEqual([]);
  tab.arrive({ id: 'codex', what: 'connected' });
  tab.arrive({ id: 'antigravity', what: 'connected' });
  expect(connectedIn(tab.sent)).toEqual(['codex']);
  await tab.end();

  useAgentAppsStore.setState({ arrived: [] });
  const late = await copyThenClose();
  setSystemTime(new Date(Date.now() + 60 * 60_000));
  late.arrive({ id: 'codex', what: 'connected' });
  expect(connectedIn(late.sent)).toEqual([]);
  await late.end();
});

test('removing an app reports how that went after Settings closes, and starts no setup', async () => {
  const removing = deferred<{ ok: true; row: AgentAppRow }>();
  const tab = await settingsTab([{ id: 'codex', isInstalled: true, entry: 'current' }], { agentAppsRemove: () => removing.promise });
  await tab.hook.settle(() => openSettings('menu'));
  const removed = removeAgentApp('codex');
  await tab.hook.settle(() => closeSettings());
  await tab.hook.settle(async () => {
    removing.settle({ ok: true, row: { id: 'codex', isInstalled: true, entry: 'none' } });
    await removed;
  });
  tab.arrive({ id: 'codex', what: 'connected' });
  await tab.end();
  expect(stepsIn(tab.sent)).toEqual(['opened:settings', 'closed:settings', 'removed:settings']);
});

test('whether the local server runs is left out until the list has been read', async () => {
  const tab = await settingsTab([], { agentAppsList: async () => { throw new Error('not read'); } });
  useAgentAppsStore.setState({ connectionFile: undefined, localUrl: undefined });
  await tab.hook.settle(() => openSettings('menu'));
  await tab.end();
  expect(appsIn(tab.sent)).toEqual([{ entry_point: 'settings', claude_code: 'unknown', codex: 'unknown', claude_desktop: 'unknown', antigravity: 'unknown' }]);
});

test('Claude is reported as the account says it stands, which is waited for, and as unknown when setup goes first', async () => {
  seedFlags({ cloudMcp: true });
  const answers = [deferred<AgentAccessList>(), deferred<AgentAccessList>()];
  const first = answers[0]!;
  const tab = await settingsTab([{ id: 'claude-desktop', isInstalled: true, entry: 'none' }], {
    onlookState: async () => ({ revision: 1, session: 'signed-in', sessionEpoch: 1, connection: 'connected', me: null, profile: null }),
    agentAccessList: () => answers.shift()!.promise,
  });
  const claude = (): unknown[] => appsIn(tab.sent).map((properties) => (properties as { claude_desktop: string }).claude_desktop);
  await tab.hook.settle(() => openSettings('menu'));
  expect(claude()).toEqual([]);
  expect(useAgentAppsStore.getState().claudeChatGrant).toBe('checking');
  await tab.hook.settle(() => first.settle({ status: 'ok', grants: [{ clientId: 'chat', kind: 'claude-ai', name: 'Claude', lastUsedAt: null }] }));
  expect(claude()).toEqual(['connected']);
  await tab.hook.settle(() => closeSettings());
  await tab.hook.settle(() => openSettings('menu'));
  expect(useAgentAppsStore.getState().claudeChatGrant).toBe('granted');
  await tab.hook.settle(() => closeSettings());
  await tab.end();
  expect(claude()).toEqual(['connected', 'unknown']);
});

test('a row says it is being checked only while a check runs, and one that ends without an answer leaves its name alone', async () => {
  const ends = {
    unknown: (check: ReturnType<typeof deferred<'unknown'>>) => check.settle('unknown'),
    refused: (check: ReturnType<typeof deferred<'unknown'>>) => check.refuse(new Error('not answered')),
  };
  for (const end of Object.values(ends)) {
    const checks = [deferred<'unknown'>(), deferred<'unknown'>()];
    const asked = [...checks];
    installBridge({
      telemetryEvent: () => {},
      agentSignInsList: async () => [],
      agentAppsList: async () => ({ rows: [{ id: 'codex', isInstalled: true, entry: 'current' }], connectionFile: 'mcp.json', localUrl: 'http://127.0.0.1:1/mcp' }),
      agentAppsCheck: () => asked.shift()!.promise,
    });
    const hook = await mountHook(() => useAgentAppRows('local'), undefined);
    const line = (): string | undefined => hook.current[0]?.status;
    await hook.settle(() => { void refreshAgentApps(); });
    expect(line()).toBe(t('settings.readiness.checking'));
    await hook.settle(() => { void refreshAgentApps(); });
    await hook.settle(() => end(checks[0]!));
    expect(line()).toBe(t('settings.readiness.checking'));
    await hook.settle(() => end(checks[1]!));
    expect(line()).toBe('');
    await hook.unmount();
    useAgentAppsStore.setState({ rows: [], signIns: {} });
  }
});

test('Claude is reported as unknown when reading the account’s list again fails, though its row keeps the last answer', async () => {
  seedFlags({ cloudMcp: true });
  let list = async (): Promise<AgentAccessList> => ({ status: 'ok', grants: [{ clientId: 'chat', kind: 'claude-ai', name: 'Claude', lastUsedAt: null }] });
  const tab = await settingsTab([{ id: 'claude-desktop', isInstalled: true, entry: 'none' }], {
    onlookState: async () => ({ revision: 1, session: 'signed-in', sessionEpoch: 1, connection: 'connected', me: null, profile: null }),
    agentAccessList: () => list(),
  });
  await tab.hook.settle(() => openSettings('menu'));
  await tab.hook.settle(() => closeSettings());
  list = async () => { throw new Error('offline'); };
  await tab.hook.settle(() => openSettings('menu'));
  expect(useAgentAppsStore.getState().claudeChatGrant).toBe('granted');
  await tab.hook.settle(() => closeSettings());
  await tab.end();
  expect(appsIn(tab.sent).map((properties) => (properties as { claude_desktop: string }).claude_desktop)).toEqual(['connected', 'unknown']);
});
