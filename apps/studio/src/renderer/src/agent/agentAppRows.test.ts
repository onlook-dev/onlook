import '../testing/dom.js';
import { afterEach, describe, expect, jest, test } from 'bun:test';
import type { AgentAccessGrant, AgentAppRow, OutsideAgentSetupEntryPoint, RendererTelemetryEvent } from '@studio/events';
import { t } from '@studio/i18n';
import { installBridge } from '../testing/bridge.js';
import { mountHook } from '../testing/mountHook.js';
import { agentAppList, agentAppRowProps, COPIED_FOR_MS, isServerMissing, otherAgentGrants, otherAgentsPrompt, otherLocalSignIns, useOtherAgentRows, usePromptRow, useAgentSetupSurface } from './agentAppRows.js';
import { hideAgentAccess, useAgentAccessStore } from './agentAccess.js';
import { agentAppView, connectAgentApp, refreshAgentApps, useAgentAppsStore, type AgentAppsState } from './agentApps.js';

afterEach(() => {
  useAgentAppsStore.setState({ rows: [], connectionFile: undefined, hostedUrl: undefined, localUrl: undefined, signIns: {} });
});

test('the other-agents prompt names the local server’s plain address, and the connection file for an app that can’t sign in, whatever the hosted server is', async () => {
  installBridge({
    agentAppsList: async () => ({ rows: [], connectionFile: '/state/mcp.json', hostedUrl: 'https://onlook.example/mcp', localUrl: 'http://127.0.0.1:47820/mcp' }),
  });
  await refreshAgentApps();
  const { localUrl, connectionFile } = useAgentAppsStore.getState();
  const prompt = otherAgentsPrompt({ localUrl: localUrl ?? '', connectionFile });
  expect(prompt).toContain('http://127.0.0.1:47820/mcp');
  expect(prompt).toContain('/state/mcp.json');
  expect(prompt).not.toContain('https://onlook.example/mcp');
});

const QUIET: Pick<AgentAppsState, 'busy' | 'failures' | 'signIns' | 'reached' | 'arrived'> = { busy: [], failures: {}, signIns: {}, reached: [], arrived: [] };
const app = (over: Partial<AgentAppRow> = {}): AgentAppRow => ({ id: 'claude-code', isInstalled: true, entry: 'none', ...over });
const props = (row: AgentAppRow, state: Partial<typeof QUIET> & Partial<Pick<AgentAppsState, 'connecting'>> = {}) => agentAppRowProps(row, agentAppView(row, { ...QUIET, ...state }));

describe('what a row says and offers', () => {
  test('a scope conflict names the folder and offers a retry without claiming Claude Code is connected', () => {
    const state = { failures: { 'claude-code': 'scope-conflict' as const }, signIns: { 'claude-code': 'signed-in' as const } };
    const row = app({ entry: 'current', scopeConflictFolder: '~/sample-project' });
    const warning = props(row, state);
    expect(warning.status).toBe(t('onboarding.agentApps.status.scopeConflict', { folder: '~/sample-project' }));
    expect(warning.action?.label).toBe(t('onboarding.action.retry'));
    expect(warning.isLive).toBe(false);
    expect(props({ ...row, entry: 'foreign' }, state).action?.label).toBe(t('onboarding.agentApps.replace'));
  });

  test('a connected app carries the dot with one button; a row that needs the person carries no dot', () => {
    const connected = props(app({ entry: 'current' }), { signIns: { 'claude-code': 'signed-in' } });
    expect(connected.isLive).toBe(true);
    expect(connected.secondaryAction).toBeUndefined();
    const signedOut = props(app({ entry: 'current' }), { signIns: { 'claude-code': 'signed-out' } });
    expect(signedOut.isLive).toBe(false);
    expect(signedOut.secondaryAction).toBeDefined();
    expect(props(app({ entry: 'stale' })).isLive).toBe(false);
  });

  test('a sign-in still running shimmers, carries no dot, and offers a second button', () => {
    const waiting = props(app({ entry: 'current' }), { signIns: { 'claude-code': 'pending' } });
    expect(waiting).toMatchObject({ isWaiting: true, isLive: false });
    expect(waiting.secondaryAction).toBeDefined();
  });

  test('a row with a change running or waiting its turn reads busy', () => {
    expect(props(app(), { busy: ['codex', 'claude-code'] }).isBusy).toBe(true);
    expect(props(app(), { busy: ['codex'] }).isBusy).toBe(false);
  });

  test('a busy row says what the button pressed is doing, and an idle one says nothing of the kind', () => {
    const busy = { busy: ['claude-code' as const] };
    expect(props(app(), busy).busyStatus).toBe(t('onboarding.agentApps.busy.adding'));
    expect(props(app({ entry: 'stale' }), busy).busyStatus).toBe(t('onboarding.agentApps.busy.updating'));
    expect(props(app({ entry: 'foreign' }), busy).busyStatus).toBe(t('onboarding.agentApps.busy.replacing'));
    expect(props(app({ entry: 'current' }), { ...busy, signIns: { 'claude-code': 'signed-out' } }).busyStatus).toBe(t('onboarding.tile.signingIn'));
    const stale = app({ entry: 'stale' });
    expect(agentAppRowProps(stale, agentAppView(stale, { ...QUIET, ...busy }), 'secondary').busyStatus).toBe(t('onboarding.agentApps.busy.removing'));
    expect(props(app()).busyStatus).toBeUndefined();
  });

  test('Connect shows, on hover, the exact command main runs and the files it changes besides, and only while it is the button to press', () => {
    const connects = { command: 'claude mcp add --scope user --transport http onlook http://127.0.0.1:47820/mcp', files: ['~/.claude/settings.json'] };
    const hover = props(app({ connects })).action?.hover;
    expect(hover?.command).toBe(connects.command);
    expect(hover?.notes.map((note) => note.file)).toEqual(connects.files);
    expect(props(app({ connects, entry: 'current' }), { signIns: { 'claude-code': 'signed-in' } }).action?.hover).toBeUndefined();
    expect(props(app({ connects, entry: 'stale' })).action?.hover).toBeUndefined();
    expect(props(app()).action?.hover).toBeUndefined();
  });

  test('the hover names what follows the command, from main’s plan: Claude Code is signed in for the person, Codex opens a browser tab', () => {
    const claude = props(app({ connects: { command: 'claude mcp add', files: ['~/.claude/settings.json'], after: 'signs-in' } })).action?.hover;
    expect(claude?.after).toBe(t('onboarding.agentApps.does.signsIn', { app: t('onboarding.agentApps.name.claude-code') }));
    const codex = props(app({ id: 'codex', connects: { command: 'codex mcp add', files: ['~/.codex/config.toml'], after: 'opens-browser' } })).action?.hover;
    expect(codex?.after).toBe(t('onboarding.agentApps.does.opensBrowser', { app: t('onboarding.agentApps.name.codex') }));
    expect(props(app({ connects: { command: 'claude mcp add', files: [] } })).action?.hover?.after).toBeUndefined();
  });

  test('a row whose Connect is still answering its own sign-in reads as adding Onlook, with no second button', () => {
    const connecting = props(app({ entry: 'current' }), { connecting: ['claude-code'], signIns: { 'claude-code': 'pending' } });
    expect(connecting).toMatchObject({ isBusy: true, busyStatus: t('onboarding.agentApps.busy.adding'), isLive: false });
    expect(connecting.secondaryAction).toBeUndefined();
  });

  test('a row whose change happens in another app names what opens', () => {
    const claude: AgentAppRow = { id: 'claude-desktop', isInstalled: true, entry: 'none' };
    expect(props(claude, { busy: ['claude-desktop'] }).busyStatus).toBe(t('onboarding.agentApps.busy.opening', { app: 'claude.ai' }));
    expect(props({ id: 'codex', isInstalled: true, entry: 'none' }, { busy: ['codex'] }).busyStatus).toBe(t('onboarding.agentApps.busy.adding'));
  });

  test('a row set up but not signed in gives its own app’s way to sign in, whichever button it offers', () => {
    const line = (over: Partial<AgentAppRow>, signIn: 'signed-out' | 'pending', failures = {}): string => props({ id: 'claude-code', isInstalled: true, entry: 'current', ...over }, { signIns: { [over.id ?? 'claude-code']: signIn }, failures }).status;
    expect(line({}, 'signed-out')).toBe(t('onboarding.agentApps.status.signedOut.claude-code'));
    expect(line({ canSignIn: false }, 'signed-out')).toBe(t('onboarding.agentApps.status.signedOut.claude-code'));
    expect(line({}, 'pending')).toBe(t('onboarding.agentApps.status.waiting.claude-code'));
    expect(line({}, 'signed-out', { 'claude-code': 'sign-in' })).toBe(t('onboarding.agentApps.status.signInFailed.claude-code'));
    expect(line({ id: 'codex' }, 'signed-out')).toBe(t('onboarding.agentApps.status.signedOut.browser', { app: t('onboarding.agentApps.name.codex') }));
    expect(line({ id: 'codex' }, 'pending')).toBe(t('onboarding.agentApps.status.waiting.browser'));
    expect(line({ id: 'codex' }, 'signed-out', { codex: 'sign-in' })).toBe(t('onboarding.agentApps.status.signInFailed.browser'));
  });

  test('a connected app being removed drops its dot: the line no longer says Connected', () => {
    const connected = { signIns: { 'claude-code': 'signed-in' as const } };
    expect(props(app({ entry: 'current' }), connected).isLive).toBe(true);
    expect(props(app({ entry: 'current' }), { ...connected, busy: ['claude-code'] })).toMatchObject({ isLive: false, busyStatus: t('onboarding.agentApps.busy.removing') });
  });

  test('with no server a row leaves the notice to the list, and an old entry still says it is out of date', () => {
    expect(props(app({ blocker: 'no-server' })).status).toBe('');
    expect(props(app({ blocker: 'no-server', entry: 'stale' }))).toMatchObject({ status: t('onboarding.tile.outdated'), action: { label: t('onboarding.agentApps.remove') } });
    const local = 'http://127.0.0.1:47820/mcp';
    expect(isServerMissing([app()], { ...QUIET, localUrl: undefined })).toBe(true);
    expect(isServerMissing([app()], { ...QUIET, localUrl: local })).toBe(false);
    expect(isServerMissing([app()], { ...QUIET, failures: { 'claude-code': 'no-server' }, localUrl: local })).toBe(true);
    expect(isServerMissing([app({ id: 'claude-desktop', blocker: 'no-server' })], { ...QUIET, localUrl: local })).toBe(false);
    expect(isServerMissing([], { ...QUIET, localUrl: undefined })).toBe(false);
  });
});

describe('which rows a setup surface shows', () => {
  const all: AgentAppRow[] = (['claude-code', 'codex', 'claude-desktop'] as const).map((id) => app({ id }));

  test('the apps on this computer alone, until hosted MCP is on', () => {
    expect(agentAppList(all, QUIET).map((row) => row.id)).toEqual(['claude-code', 'codex']);
    expect(agentAppList(all, { ...QUIET, isCloudOn: true }).map((row) => row.id)).toEqual(['claude-code', 'codex', 'claude-desktop']);
  });

  test('each section takes only its own apps: Claude Code and Codex on this computer, Claude in the cloud', () => {
    expect(agentAppList(all, { ...QUIET, isCloudOn: true, place: 'local' }).map((row) => row.id)).toEqual(['claude-code', 'codex']);
    expect(agentAppList(all, { ...QUIET, isCloudOn: true, place: 'cloud' }).map((row) => row.id)).toEqual(['claude-desktop']);
    expect(agentAppList(all, { ...QUIET, place: 'cloud' })).toEqual([]);
  });

  test('Settings lists an approval only when no row set up here accounts for it', () => {
    const approval = (clientId: string, over: object = {}) => ({ clientId, name: clientId, isSelfNamed: false, approvedAt: 1, ...over });
    const signIns = [approval('cc', { app: 'claude-code' }), approval('cx', { app: 'codex' }), approval('zed')];
    expect(otherLocalSignIns(signIns, [{ id: 'claude-code', entry: 'current' }, { id: 'codex', entry: 'none' }]).map((item) => item.clientId)).toEqual(['cx', 'zed']);
  });
});

describe('the prompt for any other agent', () => {
  test('Copied reads for two seconds after a copy, then the button offers the copy again', async () => {
    jest.useFakeTimers();
    const hook = await mountHook(() => usePromptRow(async () => {}, 'prompt'), undefined);
    try {
      installBridge({ telemetryEvent: () => {} });
      await hook.settle(() => hook.current.copy());
      expect(hook.current.isCopied).toBe(true);
      await hook.settle(() => { jest.advanceTimersByTime(COPIED_FOR_MS - 1); });
      expect(hook.current.isCopied).toBe(true);
      await hook.settle(() => { jest.advanceTimersByTime(1); });
      expect(hook.current.isCopied).toBe(false);
    } finally {
      await hook.unmount();
      jest.useRealTimers();
    }
  });

  test('a second copy restarts the two seconds', async () => {
    jest.useFakeTimers();
    const hook = await mountHook(() => usePromptRow(async () => {}, 'prompt'), undefined);
    try {
      installBridge({ telemetryEvent: () => {} });
      await hook.settle(() => hook.current.copy());
      await hook.settle(() => { jest.advanceTimersByTime(COPIED_FOR_MS - 500); });
      await hook.settle(() => hook.current.copy());
      await hook.settle(() => { jest.advanceTimersByTime(COPIED_FOR_MS - 1); });
      expect(hook.current.isCopied).toBe(true);
    } finally {
      await hook.unmount();
      jest.useRealTimers();
    }
  });

  test('a copy the clipboard refused never reads Copied', async () => {
    const hook = await mountHook(() => usePromptRow(async () => { throw new Error('denied'); }, 'prompt'), undefined);
    try {
      await hook.settle(() => hook.current.copy());
      expect(hook.current.isCopied).toBe(false);
    } finally {
      await hook.unmount();
    }
  });
});

describe('where a setup surface reports from', () => {
  test('a surface reports opened from its entry point while it shows, and closed when it goes', async () => {
    const sent: RendererTelemetryEvent[] = [];
    installBridge({ telemetryEvent: (event) => { sent.push(event); }, onOnlookState: () => () => {}, onlookState: () => new Promise(() => {}), agentAppsList: async () => ({ rows: [], connectionFile: 'mcp.json' }) });
    const hook = await mountHook((entry: OutsideAgentSetupEntryPoint | null) => useAgentSetupSurface(entry), 'settings' as OutsideAgentSetupEntryPoint | null);
    expect(useAgentAppsStore.getState().entryPoint).toBe('settings');
    await hook.unmount();
    expect(useAgentAppsStore.getState().entryPoint).toBeNull();
    expect(sent.map((event) => event.event === 'outside_agent_setup_step' ? event.properties.step : event.event)).toEqual(['opened', 'outside_agent_setup_apps_shown', 'closed']);
  });
});

describe('other signed-in agents', () => {
  const grant = (clientId: string, kind: AgentAccessGrant['kind']): AgentAccessGrant => ({ clientId, kind, name: clientId, lastUsedAt: null });

  test('lists every grant no row above accounts for: not Claude chat’s, not an app set up here', () => {
    const grants = [grant('chat', 'claude-ai'), grant('code', 'claude-code'), grant('codex', 'codex'), grant('cursor', 'other'), grant('gpt', 'chatgpt')];
    const rows = [app({ entry: 'current' }), app({ id: 'codex' }), app({ id: 'claude-desktop', entry: 'current' })];
    expect(otherAgentGrants(grants, rows).map((item) => item.clientId)).toEqual(['codex', 'cursor', 'gpt']);
    expect(otherAgentGrants(grants, [app({ entry: 'stale' })]).map((item) => item.clientId)).toEqual(['codex', 'cursor', 'gpt']);
  });

  test('a sign-out that failed says so on its row, and the list shows nothing until it has loaded', async () => {
    useAgentAccessStore.setState({ phase: 'ready', grants: [grant('codex-client', 'codex')], loadedAt: 0, revoking: null, revokeFailed: 'codex-client' });
    const hook = await mountHook(() => useOtherAgentRows(), undefined);
    try {
      expect(hook.current.map((row) => row.status)).toEqual([t('account.agentAccess.revokeFailed')]);
      await hook.settle(() => { useAgentAccessStore.setState({ phase: 'loading' }); });
      expect(hook.current).toEqual([]);
    } finally {
      await hook.unmount();
      hideAgentAccess();
    }
  });
});

describe('which rows show', () => {
  const ids = (rows: { id: string }[]) => rows.map((row) => row.id);

  test('every supported app shows, installed or not; one not installed is muted with a button', () => {
    const rows = [
      app({ id: 'claude-code', isInstalled: false, blocker: 'not-installed' }),
      app({ id: 'codex', isInstalled: false, blocker: 'not-installed', entry: 'current', canRemove: false }),
      app({ id: 'claude-desktop' }),
    ];
    const shown = agentAppList(rows, { ...QUIET, isCloudOn: true });
    expect([...ids(shown)].sort()).toEqual(['claude-code', 'claude-desktop', 'codex']);
    for (const missing of shown.filter((row) => row.id !== 'claude-desktop')) expect(missing).toMatchObject({ isMuted: true, action: {} });
  });

  test('Get on an app that is not installed opens a page for it in the browser', () => {
    const opened: unknown[][] = [];
    const open = window.open;
    window.open = ((...args: unknown[]) => { opened.push(args); return null; }) as typeof window.open;
    try {
      for (const id of ['claude-code', 'codex'] as const) {
        const missing = app({ id, isInstalled: false, blocker: 'not-installed' });
        agentAppRowProps(missing, agentAppView(missing, QUIET)).action?.onPress();
      }
    } finally {
      window.open = open;
    }
    expect(opened.map(([, target]) => target)).toEqual(['_blank', '_blank']);
    const urls = opened.map(([url]) => new URL(String(url)));
    expect(urls.every((url) => url.protocol === 'https:')).toBe(true);
    expect(new Set(urls.map((url) => url.href)).size).toBe(2);
  });
});

describe('Settings opened over the onboarding step', () => {
  afterEach(() => {
    useAgentAppsStore.setState({ entryPoint: null, busy: [], failures: {} });
  });

  test('closing Settings hands reporting back to the step still showing', async () => {
    const sent: RendererTelemetryEvent[] = [];
    installBridge({
      telemetryEvent: (event) => { sent.push(event); },
      onOnlookState: () => () => {},
      onlookState: () => new Promise(() => {}),
      agentAppsList: async () => ({ rows: [], connectionFile: 'mcp.json' }),
      agentAppsCheck: async () => 'unknown',
      agentAppsConnect: async ({ id }) => ({ ok: true, row: app({ id, entry: 'current' }) }),
      settingsResolveAgentSetupCard: async () => ({ agentSetupCardResolved: true }),
    });
    const step = await mountHook(() => useAgentSetupSurface('onboarding'), undefined);
    const settings = await mountHook(() => useAgentSetupSurface('settings'), undefined);
    await settings.unmount();
    expect(useAgentAppsStore.getState().entryPoint).toBe('onboarding');
    await connectAgentApp('codex');
    await step.unmount();
    expect(useAgentAppsStore.getState().entryPoint).toBeNull();
    const steps = sent.flatMap((event) => event.event === 'outside_agent_setup_step' ? [`${event.properties.step}:${event.properties.entry_point}`] : []);
    expect(steps).toEqual(['opened:onboarding', 'opened:settings', 'closed:settings', 'client_chosen:onboarding', 'config_written:onboarding', 'closed:onboarding']);
  });
});

test('Settings closing over the onboarding step keeps the account’s grants the step reads Claude chat from', async () => {
  const grant: AgentAccessGrant = { clientId: 'chat', kind: 'claude-ai', name: 'Claude', lastUsedAt: null };
  installBridge({
    telemetryEvent: () => {},
    onOnlookState: () => () => {},
    onlookState: async () => ({ revision: 1, session: 'signed-in', sessionEpoch: 1, connection: 'connected', me: null, profile: null }),
    agentAccessList: async () => ({ status: 'ok', grants: [grant] }),
    agentAppsList: async () => ({ rows: [], connectionFile: 'mcp.json' }),
  });
  const step = await mountHook(() => useAgentSetupSurface('onboarding'), undefined);
  const settings = await mountHook(() => useAgentSetupSurface('settings'), undefined);
  await step.settle(() => new Promise((resolve) => { setTimeout(resolve, 0); }));
  expect(useAgentAccessStore.getState().grants).toEqual([grant]);
  await settings.unmount();
  expect(useAgentAccessStore.getState()).toMatchObject({ phase: 'ready', grants: [grant] });
  await step.unmount();
  hideAgentAccess();
  useAgentAppsStore.setState({ entryPoint: null });
});

describe('which button a busy row spins on', () => {
  afterEach(() => {
    useAgentAppsStore.setState({ rows: [], busy: [], pressed: {}, failures: {}, signIns: {} });
  });

  const stale = app({ entry: 'stale' });
  const pressedFor = (): AgentAppsState['pressed'] => useAgentAppsStore.getState().pressed;
  const rowNow = () => agentAppRowProps(stale, agentAppView(stale, useAgentAppsStore.getState()), pressedFor()[stale.id]);

  test('a failed Remove stops pointing at Remove once its change ends, though its follow-up check is still out', async () => {
    let answerCheck: (signIn: 'unknown') => void = () => {};
    installBridge({
      telemetryEvent: () => {},
      agentAppsRemove: async () => ({ ok: false, failure: 'not-kept', row: stale }),
      agentAppsCheck: () => new Promise((resolve) => { answerCheck = resolve; }),
    });
    useAgentAppsStore.setState({ rows: [stale] });
    rowNow().secondaryAction?.onPress();
    expect(pressedFor()).toEqual({ 'claude-code': 'secondary' });
    await until(() => !useAgentAppsStore.getState().busy.includes('claude-code'));
    expect(pressedFor()).toEqual({});
    answerCheck('unknown');
  });

  test('a main-button press clears the mark an earlier Remove left', async () => {
    let answerConnect: () => void = () => {};
    installBridge({
      telemetryEvent: () => {},
      agentAppsCheck: async () => 'unknown',
      agentAppsConnect: () => new Promise((resolve) => { answerConnect = () => resolve({ ok: true, row: app({ entry: 'current' }) }); }),
    });
    useAgentAppsStore.setState({ rows: [stale], pressed: { 'claude-code': 'secondary' } });
    rowNow().action?.onPress();
    expect(pressedFor()).toEqual({});
    expect(rowNow().busyAction).toBeUndefined();
    await until(() => { answerConnect(); return !useAgentAppsStore.getState().busy.includes('claude-code'); });
  });
});

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 50 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  expect(done()).toBe(true);
}
