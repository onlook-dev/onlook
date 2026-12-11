import '../testing/dom.js';
import { afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { AgentAppRow } from '@studio/events';
import { t } from '@studio/i18n';
import { takeComplaints } from '../testing/dom.js';
import { AgentAppsPanel } from './AgentAppsPanel.js';
import { useAgentAppsStore } from './agentApps.js';

const NOTICE = t('onboarding.agentApps.noServerNote');
const IDS = ['claude-desktop', 'codex', 'claude-code', 'antigravity'] as const;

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
  useAgentAppsStore.setState({ rows: [], hostedUrl: undefined, localUrl: undefined, connectionFile: undefined, busy: [], failures: {}, signIns: {} });
});

test('with no server the list says so once, above every row, and offers nothing to work around it', async () => {
  const rows: AgentAppRow[] = IDS.map((id) => (id === 'antigravity' ? { id, isInstalled: false, entry: 'none', blocker: 'not-installed' } : { id, isInstalled: true, entry: 'none', blocker: 'no-server' }));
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
