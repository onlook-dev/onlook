import '../testing/dom.js';
import { afterEach, expect, test } from 'bun:test';
import type { RendererTelemetryEvent } from '@studio/events';
import { installBridge } from '../testing/bridge.js';
import { mountHook } from '../testing/mountHook.js';
import { t } from '@studio/i18n';
import { useAgentAppRows, useOtherAgentRows } from '../agent/agentAppRows.js';
import { hideAgentAccess, lastUsedText, useAgentAccessStore } from '../agent/agentAccess.js';
import { useAgentAppsStore } from '../agent/agentApps.js';
import { useSettingsAgentSetupSurface } from './AgentAppsSettings.js';
import { openSettings, resetSettingsDialogForTesting } from './settingsDialogStore.js';

afterEach(() => {
  resetSettingsDialogForTesting();
  useAgentAppsStore.setState({ entryPoint: null });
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
