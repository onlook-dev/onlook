import { afterEach, expect, jest, spyOn, test } from 'bun:test';
import type { GithubImportCommand, GithubImportState, StudioIdentity } from '@studio/events';
import * as bridge from '../ipc/bridge.js';
import * as cloud from '../cloud/index.js';
import * as identityStore from '../identity/store.js';
import * as flags from '../flags/index.js';
import * as gitStatus from '../git-status/index.js';
import * as importService from './service.js';
import type { GithubBackend, GithubIdentity } from './backend.js';
import { registerGithubImportHandlers } from './index.js';

const noop = (): void => {};
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function fixture() {
  let identity: StudioIdentity | null = { source: 'provider', subject: 'account', email: '' };
  let settle!: (answer: GithubIdentity) => void;
  const answer = new Promise<GithubIdentity>((resolve) => { settle = resolve; });
  const backend: GithubBackend = {
    status: async () => ({ status: 'connected', scopes: [], expiresAt: null }),
    start: async () => ({ status: 'connecting', url: 'https://github.com/login' }),
    repositories: async () => ({ status: 'connected', repositories: [], nextPage: null }),
    credential: async () => ({ status: 'unavailable', reason: 'provider_unavailable' }),
    identity: jest.fn(() => answer),
    repositoryAccess: async () => ({ status: 'unavailable', reason: 'provider_unavailable' }),
    pullRequests: async () => ({ status: 'unavailable', reason: 'provider_unavailable' }),
  };
  const service = importService.createGithubImport({
    enabled: () => true, backend: () => backend, subject: () => identity?.subject,
    open: async () => {}, parent: async () => undefined, existing: () => undefined,
    connectEvent: noop, cloneEvent: noop, cloned: noop,
  });
  let invoke!: (event: Electron.IpcMainInvokeEvent, command: GithubImportCommand) => Promise<GithubImportState>;
  spyOn(bridge, 'handle').mockImplementation((_channel, ...handlers) => { invoke = handlers[0] as typeof invoke; });
  spyOn(flags, 'flagOn').mockReturnValue(false);
  spyOn(importService, 'createGithubImport').mockReturnValue(service);
  spyOn(cloud, 'githubBackend').mockReturnValue(backend);
  spyOn(identityStore, 'readIdentity').mockImplementation(() => identity);
  const refresh = jest.fn(async () => {});
  spyOn(gitStatus, 'gitStatusHost').mockReturnValue({ refreshForConnection: refresh } as unknown as NonNullable<ReturnType<typeof gitStatus.gitStatusHost>>);
  registerGithubImportHandlers();
  const event = { sender: { id: 1, once: noop } } as unknown as Electron.IpcMainInvokeEvent;
  return { backend, settle, refresh, service, invoke: (command: GithubImportCommand) => invoke(event, command),
    signOut: () => { identity = null; }, switchAccount: () => { identity = { source: 'provider', subject: 'other-account', email: '' }; } };
}

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

test('a connected status replies immediately even when identity never resolves', async () => {
  const flow = fixture();
  jest.useFakeTimers();
  try {
    let status: GithubImportState | undefined;
    const checking = flow.invoke({ kind: 'status' }).then((state) => { status = state; return state; });
    await flush();
    expect(status?.connection.status).toBe('connected');
    await flush();
    expect(flow.backend.identity).toHaveBeenCalledTimes(1);
    expect(flow.refresh).not.toHaveBeenCalled();
    jest.advanceTimersByTime(10_001);
    await flush();
    expect(status?.connection.status).toBe('connected');
    jest.advanceTimersByTime(18_000);
    await flush();
    expect(status?.connection.status).toBe('connected');
    expect(flow.refresh).not.toHaveBeenCalled();
    expect((await checking).connection.status).toBe('connected');
  } finally {
    flow.service.dispose();
  }
});

for (const change of ['signOut', 'switchAccount'] as const) {
  test(`a delayed identity cannot refresh GitHub after ${change}`, async () => {
    const flow = fixture();
    try {
      await flow.invoke({ kind: 'start', entryPoint: 'settings' });
      await flush();
      const state = await flow.invoke({ kind: 'status' });
      expect(state.connection.status).toBe('connected');
      await flush();
      flow[change]();
      flow.settle({ status: 'connected', account: 'example' });
      await flush();
      expect(flow.refresh).not.toHaveBeenCalled();
    } finally {
      flow.service.dispose();
    }
  });
}

test('a delayed identity still refreshes GitHub for the same account after the reply', async () => {
  const flow = fixture();
  try {
    await flow.invoke({ kind: 'start', entryPoint: 'settings' });
    await flush();
    await flow.invoke({ kind: 'status' });
    expect(flow.refresh).not.toHaveBeenCalled();
    await flush();
    flow.settle({ status: 'connected', account: 'example' });
    await flush();
    expect(flow.refresh).toHaveBeenCalledWith({ status: 'connected', account: 'example' });
  } finally {
    flow.service.dispose();
  }
});
