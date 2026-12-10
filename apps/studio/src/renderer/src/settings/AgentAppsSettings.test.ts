import '../testing/dom.js';
import { afterEach, expect, test } from 'bun:test';
import type { RendererTelemetryEvent } from '@studio/events';
import { installBridge } from '../testing/bridge.js';
import { mountHook } from '../testing/mountHook.js';
import { useAgentAppsStore } from '../agent/agentApps.js';
import { useSettingsAgentSetupSurface } from './AgentAppsSettings.js';
import { openSettings, resetSettingsDialogForTesting } from './settingsDialogStore.js';

afterEach(() => {
  resetSettingsDialogForTesting();
  useAgentAppsStore.setState({ entryPoint: null });
});

const openedFrom = async (open: () => void): Promise<unknown[]> => {
  const sent: RendererTelemetryEvent[] = [];
  installBridge({ telemetryEvent: (event) => { sent.push(event); }, agentAppsList: async () => ({ rows: [], connectionFile: 'mcp.json' }) });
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
