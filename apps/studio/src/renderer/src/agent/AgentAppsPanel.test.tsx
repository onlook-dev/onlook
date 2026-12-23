import '../testing/dom.js';
import { afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { AgentAppRow } from '@studio/events';
import { t } from '@studio/i18n';
import { seedFlags } from '../flags/store.js';
import { isControlDisabled } from '../testing/disabled.js';
import { takeComplaints } from '../testing/dom.js';
import { AgentAppsPanel } from './AgentAppsPanel.js';
import { useAgentAppsStore } from './agentApps.js';

const NOTICE = t('onboarding.agentApps.noServerNote');
const IDS = ['claude-desktop', 'codex', 'claude-code'] as const;

async function renderPanel(): Promise<{ text: string; query: (sel: string) => Element[]; unmount: () => Promise<void> }> {
  takeComplaints();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<AgentAppsPanel density="onboarding" />);
  });
  return {
    text: container.textContent ?? '',
    query: (sel) => [...container.querySelectorAll(sel)],
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
      expect(takeComplaints()).toEqual([]);
    },
  };
}

const occurrences = (text: string, part: string): number => text.split(part).length - 1;

afterEach(() => {
  useAgentAppsStore.setState({ rows: [], hostedUrl: undefined, localUrl: undefined, localServerFailure: undefined, connectionFile: undefined, busy: [], failures: {}, signIns: {} });
  seedFlags({ cloudMcp: false });
});

test('with no server the list says so once, above every row, and offers nothing to work around it', async () => {
  const rows: AgentAppRow[] = IDS.map((id) => (id === 'claude-code' ? { id, isInstalled: false, entry: 'none', blocker: 'not-installed' } : { id, isInstalled: true, entry: 'none', blocker: 'no-server' }));
  useAgentAppsStore.setState({ rows, localUrl: undefined, connectionFile: 'mcp.json' });
  const panel = await renderPanel();
  try {
    expect(occurrences(panel.text, NOTICE)).toBe(1);
    expect(panel.text.indexOf(NOTICE)).toBeLessThan(panel.text.indexOf(t('onboarding.agentApps.name.codex')));
    expect(panel.query('[data-testid="agent-app-diy-show"], [data-testid="agent-app-diy-copy"]')).toHaveLength(0);
    expect(panel.query('[data-testid="agent-app-diy-row"]')).toHaveLength(1);
    expect(panel.query('[data-testid$="-action"]')).toHaveLength(0);
    expect(panel.text).not.toContain(t('onboarding.agentApps.status.notInstalled'));
  } finally {
    await panel.unmount();
  }
});

test('with a server the list carries no notice and the prompt row offers its prompt', async () => {
  useAgentAppsStore.setState({ rows: IDS.map((id) => ({ id, isInstalled: true, entry: 'none' })), localUrl: 'http://127.0.0.1:47820/mcp', connectionFile: 'mcp.json' });
  const panel = await renderPanel();
  try {
    expect(occurrences(panel.text, NOTICE)).toBe(0);
    expect(panel.query('[data-testid="agent-app-diy-show"]')).toHaveLength(1);
  } finally {
    await panel.unmount();
  }
});

test.each([
  ['port-in-use', 'onboarding.agentApps.portInUse'],
  ['port-blocked', 'onboarding.agentApps.portBlocked'],
  ['other', 'onboarding.agentApps.serverStartFailed'],
] as const)('explains %s instead of saying MCP is missing', async (reason, key) => {
  const port = 47820;
  useAgentAppsStore.setState({
    rows: [{ id: 'codex', isInstalled: true, entry: 'none', blocker: 'no-server' }],
    localServerFailure: { port, reason },
  });
  const panel = await renderPanel();
  try {
    expect(panel.query('[data-testid="agent-apps-no-server"]').map((notice) => notice.textContent)).toEqual([t(key, { port })]);
    expect(panel.text).not.toContain(NOTICE);
    expect(panel.query('[data-testid$="-action"]')).toHaveLength(0);
  } finally {
    await panel.unmount();
  }
});

test('the apps on this computer close with the prompt row, and the cloud connectors follow in their own group only while hosted MCP is on', async () => {
  useAgentAppsStore.setState({ rows: IDS.map((id) => ({ id, isInstalled: true, entry: 'none' })), localUrl: 'http://127.0.0.1:47820/mcp', connectionFile: 'mcp.json' });
  const local = await renderPanel();
  try {
    expect(local.query('[data-testid="agent-apps-cloud"]')).toHaveLength(0);
    expect(local.query('[data-testid="agent-app-claude-desktop"]')).toHaveLength(0);
  } finally {
    await local.unmount();
  }
  seedFlags({ cloudMcp: true });
  const both = await renderPanel();
  try {
    const [localGroup] = both.query('[data-testid="agent-apps-list"]');
    const [cloudGroup] = both.query('[data-testid="agent-apps-cloud"]');
    const localRows = [...(localGroup?.querySelectorAll('[data-testid^="agent-app-"][data-busy], [data-testid="agent-app-diy-row"]') ?? [])].map((row) => row.getAttribute('data-testid'));
    expect(localRows).toEqual(['agent-app-claude-code', 'agent-app-codex', 'agent-app-diy-row']);
    expect(cloudGroup?.querySelector('[data-testid="agent-app-claude-desktop"]')).not.toBeNull();
    expect(cloudGroup?.querySelector('[data-testid="agent-apps-cloud-tag"]')).not.toBeNull();
  } finally {
    await both.unmount();
  }
});

test('pressing Connect keeps the same button through the busy row, so keyboard focus stays on it', async () => {
  const connects = { command: 'claude mcp add --scope user --transport http onlook http://127.0.0.1:47820/mcp', files: ['~/.claude/settings.json'] };
  useAgentAppsStore.setState({ rows: [{ id: 'claude-code', isInstalled: true, entry: 'none', connects }], localUrl: 'http://127.0.0.1:47820/mcp', connectionFile: 'mcp.json' });
  const panel = await renderPanel();
  try {
    const [before] = panel.query('[data-testid="agent-app-claude-code-action"]');
    await act(async () => useAgentAppsStore.setState({ busy: ['claude-code'] }));
    const [during] = panel.query('[data-testid="agent-app-claude-code-action"]');
    const isDisabledDuring = isControlDisabled(during);
    await act(async () => useAgentAppsStore.setState({ busy: [], rows: [{ id: 'claude-code', isInstalled: true, entry: 'current', connects }] }));
    const [after] = panel.query('[data-testid="agent-app-claude-code-action"]');
    expect(before).toBeDefined();
    expect(during).toBe(before);
    expect(isDisabledDuring).toBe(false);
    expect(after).toBe(before);
  } finally {
    await panel.unmount();
  }
});
