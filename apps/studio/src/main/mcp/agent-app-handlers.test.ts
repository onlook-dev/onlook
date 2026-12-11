import { afterAll, afterEach, expect, mock, test } from 'bun:test';
import { IPC_INVOKE } from '@studio/events';
import { app } from 'electron';
import { followFirstSignedInRead, primeFlags, resetFlagsForTesting, type FlagReadScope } from '../flags/index.js';

const registered: string[] = [];
mock.module('../ipc/bridge.js', () => ({ handle: (channel: string) => { registered.push(channel); }, on: () => {} }));
const { registerAgentAppHandlers } = await import('./agent-app-host.js');

const quitting = app as unknown as { on?: unknown };
quitting.on = () => app;

afterAll(() => {
  delete quitting.on;
});

afterEach(() => {
  resetFlagsForTesting();
  registered.length = 0;
});

const AGENT_APP_CHANNELS = [IPC_INVOKE.agentAppsList, IPC_INVOKE.agentSignInsList, IPC_INVOKE.agentSignInsRevoke, IPC_INVOKE.agentAppsConnect, IPC_INVOKE.agentAppsSignIn, IPC_INVOKE.agentAppsCheck, IPC_INVOKE.agentAppsRemove];

function provider(answer: () => boolean | undefined) {
  const listeners: ((scope: FlagReadScope) => void)[] = [];
  return {
    flag: (key: string) => (key === 'outside-agent-setup' ? answer() : undefined),
    onFlagsRead: (listener: (scope: FlagReadScope) => void) => {
      listeners.push(listener);
      return () => {};
    },
    read: (scope: FlagReadScope) => { for (const listener of listeners) listener(scope); },
  };
}

test('agent app handlers registered at boot with the flag off answer, once each, after the first signed-in read turns it on (ONL-3608)', () => {
  let answer: boolean | undefined;
  const cloud = provider(() => answer);
  const failed: unknown[] = [];
  primeFlags(cloud.flag);
  followFirstSignedInRead(cloud, (read) => failed.push(...read.failed));
  registerAgentAppHandlers(() => undefined);
  expect(registered).toEqual([]);
  answer = true;
  cloud.read('account');
  cloud.read('account');
  expect(registered).toEqual(AGENT_APP_CHANNELS);
  expect(failed).toEqual([]);
});

test('agent app handlers register once at boot when the flag is already on, and a signed-in read adds none', () => {
  const cloud = provider(() => true);
  primeFlags(cloud.flag);
  followFirstSignedInRead(cloud, () => {});
  registerAgentAppHandlers(() => undefined);
  cloud.read('account');
  expect(registered).toEqual(AGENT_APP_CHANNELS);
});
