import { afterAll, afterEach, beforeAll, expect, jest, mock, spyOn, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { app } from 'electron';
import type { GithubImportCommand, GithubImportState, GithubRepository } from '@studio/events';
import { createFakeProvider } from '../cloud/provider-fake.js';
import { resetIdentityCache, writeIdentity } from '../identity/store.js';
import * as bridge from '../ipc/bridge.js';
import * as flags from '../flags/index.js';
import * as importService from './service.js';
import type { GithubBackend, GithubIdentity } from './backend.js';

const provider = createFakeProvider({ session: true });
const originalCreate = importService.createGithubImport;
const identity = { source: 'provider' as const, subject: 'example-account', email: '' };
const repository: GithubRepository = { id: 1, fullName: 'example/repository', private: false, defaultBranch: 'main', archived: false, canPull: true, canPush: true };
const originalFocus = app.focus;
const savedRoot = process.env['STUDIO_STATE_ROOT'];
mock.module('@onlook/cloud-provider', () => provider.module);
mock.module('../window/host.js', () => ({ everyRenderer: () => [], restoreAllMinimized: () => {} }));
mock.module('../tabs/broadcast.js', () => ({ broadcastToRenderers: () => {}, sendToRenderer: () => {} }));
mock.module('../identity/picture.js', () => ({ resolvePicture: async () => null }));

beforeAll(async () => {
  process.env['STUDIO_STATE_ROOT'] = mkdtempSync(join(tmpdir(), 'studio-github-session-'));
  resetIdentityCache();
  writeIdentity(identity);
  app.focus = () => {};
  const { initializeOnlook } = await import('../cloud/index.js');
  await initializeOnlook();
});

afterEach(() => { jest.restoreAllMocks(); });
afterAll(async () => {
  const { disposeOnlook } = await import('../cloud/index.js');
  await disposeOnlook();
  app.focus = originalFocus;
  resetIdentityCache();
  if (savedRoot === undefined) delete process.env['STUDIO_STATE_ROOT'];
  else process.env['STUDIO_STATE_ROOT'] = savedRoot;
});

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>((settle) => { resolve = settle; });
  return { promise, resolve };
}

async function fixture() {
  const cloud = await import('../cloud/index.js');
  const gitStatus = await import('../git-status/index.js');
  const { completeBrowserSignIn } = await import('../identity/ipc.js');
  const { registerGithubImportHandlers } = await import('./index.js');
  provider.setSession(true);
  completeBrowserSignIn(identity);
  const cloned = jest.fn();
  const result = deferred<Awaited<ReturnType<NonNullable<importService.GithubImportDeps['clone']>>>>();
  let signal!: AbortSignal;
  const backend: GithubBackend = {
    start: async () => ({ status: 'connecting', url: 'https://github.com/login' }),
    status: jest.fn(async () => ({ status: 'connected' as const, scopes: [], expiresAt: null })),
    repositories: async () => ({ status: 'connected', repositories: [repository], nextPage: null }),
    credential: async () => ({ status: 'ready', remoteUrl: 'https://github.com/example/repository.git', username: 'x-access-token', password: 'example', expiresAt: Date.now() + 300_000 }),
  };
  let invoke!: (event: Electron.IpcMainInvokeEvent, command: GithubImportCommand) => Promise<GithubImportState>;
  spyOn(bridge, 'handle').mockImplementation((_channel, ...handlers) => { invoke = handlers[0] as typeof invoke; });
  spyOn(flags, 'flagOn').mockReturnValue(false);
  spyOn(cloud, 'githubBackend').mockReturnValue(backend);
  const refresh = jest.fn(async () => {});
  spyOn(gitStatus, 'gitStatusHost').mockReturnValue({ refreshForConnection: refresh } as unknown as NonNullable<ReturnType<typeof gitStatus.gitStatusHost>>);
  spyOn(importService, 'createGithubImport').mockImplementation((deps) => originalCreate({
    ...deps, enabled: () => true, open: async () => {}, parent: async () => '/example', existing: () => undefined,
    branches: async () => ['main'], cloned,
    clone: (options) => { signal = options.signal; return result.promise; },
  }));
  let changes = 0;
  const unsubscribe = cloud.onAccountSessionChanged(() => { changes += 1; });
  registerGithubImportHandlers();
  let destroy = (): void => {};
  const event = { sender: { id: 1, once: (_event: string, listener: () => void) => { destroy = listener; } } } as unknown as Electron.IpcMainInvokeEvent;
  return {
    backend, cloned, result, refresh, signal: () => signal, changes: () => changes,
    invoke: (command: GithubImportCommand) => invoke(event, command),
    signIn: () => completeBrowserSignIn(identity),
    signOut: () => provider.setSession(false, 'signed-out'),
    switchAccount: () => completeBrowserSignIn({ ...identity, subject: 'other-account' }),
    dispose: () => { destroy(); unsubscribe(); },
  };
}

// The report names the account already signed in, so the session is unchanged and nothing is notified (ONL-2889, ONL-3411).
test('a real same-account identity preserves a clone without a session notification', async () => {
  const flow = await fixture();
  try {
    await flow.invoke({ kind: 'status' });
    await flow.invoke({ kind: 'repositories' });
    await flow.invoke({ kind: 'select', repositoryId: repository.id });
    await flow.invoke({ kind: 'clone', repositoryId: repository.id, branch: 'main', entryPoint: 'projects' });
    await Bun.sleep(0);
    expect(flow.signal().aborted).toBe(false);
    const before = flow.changes();
    flow.signIn();
    expect(flow.changes() - before).toBe(0);
    expect(flow.signal().aborted).toBe(false);
    expect((await flow.invoke({ kind: 'status' })).phase).toBe('cloning');
    flow.result.resolve({ ok: true, sourcePath: '/example/source' });
    const completed = await flow.invoke({ kind: 'cancel' });
    expect(completed.phase).toBe('done');
    expect(completed.sourcePath).toBe('/example/source');
    expect(flow.cloned).toHaveBeenCalledWith('/example/source');
  } finally { flow.dispose(); }
});

test('a real same-account identity reuses the pending status answer without a session notification', async () => {
  const flow = await fixture();
  try {
    const answer = deferred<Awaited<ReturnType<GithubBackend['status']>>>();
    flow.backend.status = jest.fn(() => answer.promise);
    const pending = flow.invoke({ kind: 'status' });
    await Bun.sleep(0);
    const before = flow.changes();
    flow.signIn();
    expect(flow.changes() - before).toBe(0);
    const retry = flow.invoke({ kind: 'status' });
    await Bun.sleep(0);
    expect(flow.backend.status).toHaveBeenCalledTimes(1);
    answer.resolve({ status: 'connected', scopes: [], expiresAt: null });
    expect((await pending).connection.status).toBe('connected');
    expect((await retry).connection.status).toBe('connected');
  } finally { flow.dispose(); }
});

for (const change of ['signOut', 'switchAccount'] as const) {
  test(`a real ${change} notification cancels cloning and ignores its late source path`, async () => {
    const flow = await fixture();
    try {
      await flow.invoke({ kind: 'status' });
      await flow.invoke({ kind: 'repositories' });
      await flow.invoke({ kind: 'select', repositoryId: repository.id });
      await flow.invoke({ kind: 'clone', repositoryId: repository.id, branch: 'main', entryPoint: 'projects' });
      await Bun.sleep(0);
      flow[change]();
      expect(flow.signal().aborted).toBe(true);
      flow.result.resolve({ ok: true, sourcePath: '/example/source' });
      const cancelled = await flow.invoke({ kind: 'cancel' });
      expect(cancelled.phase).toBe('idle');
      expect(cancelled.sourcePath).toBeUndefined();
      expect(flow.cloned).not.toHaveBeenCalled();
    } finally { flow.dispose(); }
  });
}

for (const change of ['same-account', 'signed-out'] as const) {
  test(`a real ${change} notification ${change === 'same-account' ? 'preserves' : 'cancels'} the pending identity answer`, async () => {
    const flow = await fixture();
    try {
      const answer = deferred<GithubIdentity>();
      flow.backend.identity = jest.fn(() => answer.promise);
      flow.backend.repositoryAccess = async () => ({ status: 'unavailable', reason: 'provider_unavailable' });
      flow.backend.pullRequests = async () => ({ status: 'unavailable', reason: 'provider_unavailable' });
      await flow.invoke({ kind: 'start', entryPoint: 'settings' });
      await new Promise((resolve) => setImmediate(resolve));
      await flow.invoke({ kind: 'status' });
      await new Promise((resolve) => setImmediate(resolve));
      expect(flow.backend.identity).toHaveBeenCalledTimes(1);
      if (change === 'signed-out') flow.signOut();
      flow.signIn();
      answer.resolve({ status: 'connected', account: 'example' });
      await new Promise((resolve) => setImmediate(resolve));
      if (change === 'same-account') expect(flow.refresh).toHaveBeenCalledWith({ status: 'connected', account: 'example' });
      else expect(flow.refresh).not.toHaveBeenCalled();
    } finally { flow.dispose(); }
  });
}
