import '../testing/dom.js';
import { afterEach, expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { StartHold } from '@studio/events';
import { useAgentAppsStore } from '../agent/agentApps.js';
import { installBridge } from '../testing/bridge.js';
import { takeComplaints } from '../testing/dom.js';
import { resetSettingsDialogForTesting, useSettingsDialogStore } from '../settings/settingsDialogStore.js';
import { HeldAgentChoice } from './AgentChoiceNotice.js';
import { isControlDisabled } from '../testing/disabled.js';

const initialApps = useAgentAppsStore.getState();
let root: Root | undefined;
let container: HTMLElement | undefined;

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = undefined;
  container?.remove();
  container = undefined;
  useAgentAppsStore.setState(initialApps);
  resetSettingsDialogForTesting();
  expect(takeComplaints()).toEqual([]);
});

async function render(hold: StartHold, localUrl?: string): Promise<HTMLElement> {
  installBridge({ telemetryEvent: () => undefined, agentAppsList: async () => ({ rows: [], connectionFile: '/tmp/onlook-mcp.json', ...(localUrl === undefined ? {} : { localUrl }) }) });
  container = document.createElement('div');
  document.body.appendChild(container);
  await act(async () => { root = createRoot(container!); root.render(<HeldAgentChoice startHold={hold} />); });
  return container;
}

const press = async (into: HTMLElement, row: 'chat' | 'app'): Promise<void> => {
  await act(async () => { into.querySelector<HTMLButtonElement>(`[data-testid="chat-agent-choice-${row}-action"]`)!.click(); });
};

const rowOrder = (into: HTMLElement): string[] =>
  [...into.querySelectorAll('[data-testid^="chat-agent-choice-"][data-testid$="-action"]')].map((button) => button.getAttribute('data-testid') ?? '');

it('offers chat first with Set up and Connect when no agent app is signed in', async () => {
  const into = await render({ harness: 'codex', reason: 'signed-out', hasLocalAgentApp: false });
  expect(rowOrder(into)).toEqual(['chat-agent-choice-chat-action', 'chat-agent-choice-app-action']);
  expect(into.textContent).toContain('Onlook MCP on this computer');
  expect(into.querySelector('[data-testid="chat-agent-choice-connected"]')).toBeNull();

  await press(into, 'chat');
  expect(useSettingsDialogStore.getState()).toMatchObject({ isOpen: true, source: 'chat-agent-choice', setup: 'codex' });

  resetSettingsDialogForTesting();
  await press(into, 'app');
  expect(useSettingsDialogStore.getState()).toMatchObject({ isOpen: true, source: 'chat-agent-choice', focus: 'agent-apps', setup: null });
});

it('leads with the signed-in agent app and copies the Manual setup prompt', async () => {
  const written: string[] = [];
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { written.push(text); } }, configurable: true });
  const into = await render({ harness: 'claude', reason: 'signed-out', hasLocalAgentApp: true }, 'http://127.0.0.1:4777/mcp');
  expect(rowOrder(into)).toEqual(['chat-agent-choice-app-action', 'chat-agent-choice-chat-action']);
  expect(into.textContent).toContain('Ask it to start this project');
  expect(into.querySelector('[data-testid="chat-agent-choice-connected"]')?.getAttribute('aria-label')).toBe('Connected');
  const copy = into.querySelector<HTMLButtonElement>('[data-testid="chat-agent-choice-app-action"]')!;
  expect(copy.getAttribute('aria-label')).toBe('Copy prompt');
  expect(copy.textContent).toBe('Copy');

  await press(into, 'app');
  expect(written).toHaveLength(1);
  expect(written[0]).toContain('http://127.0.0.1:4777/mcp');
  expect(copy.textContent).toBe('Copied');

  await press(into, 'chat');
  expect(useSettingsDialogStore.getState()).toMatchObject({ isOpen: true, setup: 'claude' });
});

it('asks again for Onlook MCP’s address when the first list had none, and copies once it has one', async () => {
  const written: string[] = [];
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { written.push(text); } }, configurable: true });
  const into = await render({ harness: 'claude', reason: 'signed-out', hasLocalAgentApp: true });
  const copy = into.querySelector<HTMLButtonElement>('[data-testid="chat-agent-choice-app-action"]')!;
  expect(isControlDisabled(copy)).toBe(false);

  await press(into, 'app');
  expect(written).toEqual([]);

  installBridge({ telemetryEvent: () => undefined, agentAppsList: async () => ({ rows: [], connectionFile: '/tmp/onlook-mcp.json', localUrl: 'http://127.0.0.1:4777/mcp' }) });
  await press(into, 'app');
  expect(written).toHaveLength(1);
  expect(written[0]).toContain('http://127.0.0.1:4777/mcp');
});

it('asks again after a list that failed', async () => {
  const written: string[] = [];
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { written.push(text); } }, configurable: true });
  installBridge({ telemetryEvent: () => undefined, agentAppsList: async () => { throw new Error('no answer'); } });
  container = document.createElement('div');
  document.body.appendChild(container);
  await act(async () => { root = createRoot(container!); root.render(<HeldAgentChoice startHold={{ harness: 'codex', reason: 'signed-out', hasLocalAgentApp: true }} />); });
  expect(useAgentAppsStore.getState().isPrimed).toBe(true);

  installBridge({ telemetryEvent: () => undefined, agentAppsList: async () => ({ rows: [], connectionFile: '/tmp/onlook-mcp.json', localUrl: 'http://127.0.0.1:4777/mcp' }) });
  await press(container, 'app');
  expect(written).toHaveLength(1);
});
