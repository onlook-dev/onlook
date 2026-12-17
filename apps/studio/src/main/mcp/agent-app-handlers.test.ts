import { afterAll, expect, mock, test } from 'bun:test';
import { IPC_INVOKE } from '@studio/events';
import { app } from 'electron';

const registered: string[] = [];
mock.module('../ipc/bridge.js', () => ({ handle: (channel: string) => { registered.push(channel); }, on: () => {} }));
const { registerAgentAppHandlers } = await import('./agent-app-host.js');

const quitting = app as unknown as { on?: unknown };
quitting.on = () => app;

afterAll(() => {
  delete quitting.on;
});

const AGENT_APP_CHANNELS = [IPC_INVOKE.agentAppsList, IPC_INVOKE.agentSignInsList, IPC_INVOKE.agentSignInsRevoke, IPC_INVOKE.agentAppsConnect, IPC_INVOKE.agentAppsSignIn, IPC_INVOKE.agentAppsCheck, IPC_INVOKE.agentAppsRemove];

test('registering the agent app handlers answers each agent app channel once', () => {
  registerAgentAppHandlers(() => undefined);
  expect(registered).toEqual(AGENT_APP_CHANNELS);
});
