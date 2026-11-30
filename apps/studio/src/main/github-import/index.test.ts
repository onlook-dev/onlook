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

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>((settle) => { resolve = settle; });
  return { promise, resolve };
}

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
  let accountChanged = noop;
  spyOn(cloud, 'onAccountSessionChanged').mockImplementation((listener) => { accountChanged = listener; return noop; });
  spyOn(identityStore, 'readIdentity').mockImplementation(() => identity);
  const refresh = jest.fn(async () => {});
  spyOn(gitStatus, 'gitStatusHost').mockReturnValue({ refreshForConnection: refresh } as unknown as NonNullable<ReturnType<typeof gitStatus.gitStatusHost>>);
  registerGithubImportHandlers();
  let destroy = noop;
  const event = { sender: { id: 1, once: (_event: string, listener: () => void) => { destroy = listener; } } } as unknown as Electron.IpcMainInvokeEvent;
  return { backend, settle, refresh, service, invoke: (command: GithubImportCommand) => invoke(event, command),
    destroy: () => destroy(),
    accountChanged: () => accountChanged(),
    signIn: () => { identity = { source: 'provider', subject: 'account', email: '' }; },
    signOut: () => { identity = null; }, switchAccount: () => { identity = { source: 'provider', subject: 'other-account', email: '' }; } };
}

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

for (const order of ['older-first', 'newer-first'] as const) {
  test(`overlapping identity reads apply only the newest status request with ${order} completion`, async () => {
    const flow = fixture();
    const older = deferred<GithubIdentity>();
    const newer = deferred<GithubIdentity>();
    try {
      await flow.invoke({ kind: 'start', entryPoint: 'settings' });
      await flush();
      flow.backend.identity = jest.fn().mockImplementationOnce(() => older.promise).mockImplementationOnce(() => newer.promise);
      await flow.invoke({ kind: 'status' });
      await flush();
      await flow.invoke({ kind: 'status' });
      await flush();
      expect(flow.backend.identity).toHaveBeenCalledTimes(2);
      if (order === 'older-first') {
        older.resolve({ status: 'connected', account: 'older-account' });
        await flush();
        expect(flow.refresh).not.toHaveBeenCalled();
      }
      newer.resolve({ status: 'connected', account: 'newer-account' });
      await flush();
      older.resolve({ status: 'connected', account: 'older-account' });
      await flush();
      expect(flow.refresh).toHaveBeenCalledTimes(1);
      expect(flow.refresh).toHaveBeenCalledWith({ status: 'connected', account: 'newer-account' });
    } finally {
      flow.service.dispose();
    }
  });
}

test('a status superseded before its answer cannot start an identity read', async () => {
  const flow = fixture();
  const answer = deferred<Awaited<ReturnType<GithubBackend['status']>>>();
  try {
    flow.backend.status = () => answer.promise;
    const pending = flow.invoke({ kind: 'status' });
    await flush();
    await flow.invoke({ kind: 'start', entryPoint: 'settings' });
    await flush();
    answer.resolve({ status: 'connected', scopes: [], expiresAt: null });
    await pending;
    await flush();
    expect(flow.backend.identity).not.toHaveBeenCalled();
  } finally {
    flow.service.dispose();
  }
});

test('destroying a sender cancels its deferred identity result', async () => {
  const flow = fixture();
  await flow.invoke({ kind: 'start', entryPoint: 'settings' });
  await flush();
  await flow.invoke({ kind: 'status' });
  await flush();
  flow.destroy();
  flow.settle({ status: 'connected', account: 'example' });
  await flush();
  expect(flow.refresh).not.toHaveBeenCalled();
});

test('signing out and back into the same account invalidates a previous status request', async () => {
  const flow = fixture();
  const older = deferred<Awaited<ReturnType<GithubBackend['status']>>>();
  try {
    flow.backend.status = jest.fn().mockImplementationOnce(() => older.promise).mockResolvedValue({ status: 'disconnected' });
    const pending = flow.invoke({ kind: 'status' });
    await flush();
    flow.signOut();
    flow.accountChanged();
    flow.signIn();
    flow.accountChanged();
    expect((await flow.invoke({ kind: 'status' })).connection.status).toBe('disconnected');
    expect(flow.backend.status).toHaveBeenCalledTimes(2);
    older.resolve({ status: 'connected', scopes: [], expiresAt: null });
    const stale = await pending;
    expect(stale.enabled).toBe(false);
    expect(stale.connection.status).toBe('checking');
    expect((await flow.invoke({ kind: 'cancel' })).connection.status).toBe('disconnected');
    await flush();
    expect(flow.backend.identity).not.toHaveBeenCalled();
  } finally {
    flow.service.dispose();
  }
});

test('signing out and back into the same account cancels a previous identity result', async () => {
  const flow = fixture();
  try {
    await flow.invoke({ kind: 'start', entryPoint: 'settings' });
    await flush();
    await flow.invoke({ kind: 'status' });
    await flush();
    flow.signOut();
    flow.accountChanged();
    flow.signIn();
    flow.accountChanged();
    flow.settle({ status: 'connected', account: 'example' });
    await flush();
    expect(flow.refresh).not.toHaveBeenCalled();
  } finally {
    flow.service.dispose();
  }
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
