import { afterEach, expect, jest, spyOn, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IPC_INVOKE, type GithubProjectResult } from '@studio/events';
import * as cloud from '../cloud/index.js';
import * as gate from '../diagnostics/gate.js';
import * as gitStatus from '../git-status/index.js';
import * as bridge from '../ipc/bridge.js';
import type { SenderProject } from '../ipc/project-scope.js';
import { projectKey } from '../project/key.js';
import { registerGithubProjectHandlers } from './index.js';
import { githubProjectResult } from './messages.js';
import * as projectService from './service.js';

const noop = (): void => {};
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const requestId = 'ABCDEF12-3456-4789-ABCD-EF1234567890';
const command = { kind: 'fetch', branch: 'fixture-branch' } as const;
const request = { id: requestId, command };
const proof = globalThis as { __studioGithubProjectProof?: { install(deps: Partial<projectService.GithubProjectDeps>): void } };
const previousProof = proof.__studioGithubProjectProof;

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<Value>((settle, refuse) => { resolve = settle; reject = refuse; });
  return { promise, resolve, reject };
}

function fixture() {
  const root = join(tmpdir(), 'github-project-ipc-fixture');
  const project: SenderProject = { root, key: projectKey(root), canvasDocument: undefined };
  const result = githubProjectResult('fetched');
  const service = projectService.createGithubProjectService({
    enabled: () => false, subject: () => undefined, backend: () => undefined, project: () => undefined,
  });
  const run = spyOn(service, 'run').mockResolvedValue(result);
  const cancel = spyOn(service, 'cancel').mockImplementation(noop);
  const create = spyOn(projectService, 'createGithubProjectService').mockReturnValue(service);
  let invoke!: (project: SenderProject, request: unknown, event: Electron.IpcMainInvokeEvent) => Promise<GithubProjectResult>;
  spyOn(bridge, 'handle').mockImplementation((channel, ...handlers) => {
    if (channel === IPC_INVOKE.githubProject) invoke = handlers[0] as typeof invoke;
  });
  spyOn(cloud, 'onAccountSessionChanged').mockReturnValue(noop);
  spyOn(gate, 'proofSwitchOn').mockImplementation((name) => name === 'STUDIO_GITHUB_PROOF');
  const refresh = jest.fn(async () => {});
  spyOn(gitStatus, 'gitStatusHost').mockReturnValue({ turnEnded: refresh } as unknown as NonNullable<ReturnType<typeof gitStatus.gitStatusHost>>);
  registerGithubProjectHandlers();
  proof.__studioGithubProjectProof!.install({});
  const sender = new EventEmitter();
  const once = spyOn(sender, 'once');
  const removeListener = spyOn(sender, 'removeListener');
  const event = { sender } as unknown as Electron.IpcMainInvokeEvent;
  return { root, result, run, cancel, create, refresh, sender, once, removeListener,
    invoke: (value: unknown) => invoke(project, value, event) };
}

afterEach(() => {
  proof.__studioGithubProjectProof?.install({});
  if (previousProof === undefined) delete proof.__studioGithubProjectProof;
  else proof.__studioGithubProjectProof = previousProof;
  jest.restoreAllMocks();
});

test('the project reply preserves the request id and root and waits for refresh before cleaning up', async () => {
  const flow = fixture();
  const operation = deferred<GithubProjectResult>();
  const refresh = deferred<void>();
  flow.run.mockReturnValue(operation.promise);
  flow.refresh.mockReturnValue(refresh.promise);
  let replied = false;
  const pending = flow.invoke(request).then((result) => { replied = true; return result; });
  expect(flow.run).toHaveBeenCalledTimes(1);
  expect(flow.run).toHaveBeenCalledWith(flow.root, command, undefined, requestId, expect.any(Function));
  expect(flow.once).toHaveBeenCalledTimes(1);
  expect(flow.once).toHaveBeenCalledWith('destroyed', expect.any(Function));
  await flush();
  expect(flow.refresh).not.toHaveBeenCalled();
  expect(replied).toBe(false);
  operation.resolve(flow.result);
  await flush();
  expect(flow.refresh).toHaveBeenCalledTimes(1);
  expect(flow.refresh).toHaveBeenCalledWith(flow.root, requestId);
  expect(replied).toBe(false);
  expect(flow.sender.listenerCount('destroyed')).toBe(1);
  expect(flow.removeListener).not.toHaveBeenCalled();
  refresh.resolve();
  expect(await pending).toBe(flow.result);
  expect(replied).toBe(true);
  expect(flow.removeListener).toHaveBeenCalledTimes(1);
  expect(flow.removeListener).toHaveBeenCalledWith('destroyed', flow.once.mock.calls[0]![1]);
  expect(flow.sender.listenerCount('destroyed')).toBe(0);
  flow.sender.emit('destroyed');
  expect(flow.cancel).not.toHaveBeenCalled();
});

test('a retired refresh rejects the registered project callback and removes its destroyed listener', async () => {
  const flow = fixture();
  const refresh = deferred<void>();
  const retirement = new Error('Git status refresh was retired');
  flow.refresh.mockReturnValue(refresh.promise);
  const pending = flow.invoke(request);
  const rejection = pending.then(() => undefined, (error: unknown) => error);
  await flush();
  expect(flow.refresh).toHaveBeenCalledTimes(1);
  expect(flow.refresh).toHaveBeenCalledWith(flow.root, requestId);
  expect(flow.sender.listenerCount('destroyed')).toBe(1);
  expect(flow.removeListener).not.toHaveBeenCalled();
  refresh.reject(retirement);
  expect(await rejection).toBe(retirement);
  expect(flow.removeListener).toHaveBeenCalledTimes(1);
  expect(flow.removeListener).toHaveBeenCalledWith('destroyed', flow.once.mock.calls[0]![1]);
  expect(flow.sender.listenerCount('destroyed')).toBe(0);
  flow.sender.emit('destroyed');
  expect(flow.cancel).not.toHaveBeenCalled();
});

test('a rejected service run removes its destroyed listener without starting refresh', async () => {
  const flow = fixture();
  const operation = deferred<GithubProjectResult>();
  const failure = new Error('Fixture operation rejected');
  flow.run.mockReturnValue(operation.promise);
  const pending = flow.invoke(request);
  const rejection = pending.then(() => undefined, (error: unknown) => error);
  expect(flow.sender.listenerCount('destroyed')).toBe(1);
  operation.reject(failure);
  expect(await rejection).toBe(failure);
  expect(flow.refresh).not.toHaveBeenCalled();
  expect(flow.removeListener).toHaveBeenCalledTimes(1);
  expect(flow.removeListener).toHaveBeenCalledWith('destroyed', flow.once.mock.calls[0]![1]);
  expect(flow.sender.listenerCount('destroyed')).toBe(0);
  flow.sender.emit('destroyed');
  expect(flow.cancel).not.toHaveBeenCalled();
});

test('destroying the sender cancels its owned request id and root', async () => {
  const flow = fixture();
  const operation = deferred<GithubProjectResult>();
  flow.run.mockReturnValue(operation.promise);
  const pending = flow.invoke(request);
  expect(flow.cancel).not.toHaveBeenCalled();
  expect(flow.sender.emit('destroyed')).toBe(true);
  expect(flow.cancel).toHaveBeenCalledTimes(1);
  expect(flow.cancel).toHaveBeenCalledWith(flow.root, requestId);
  flow.sender.emit('destroyed');
  expect(flow.cancel).toHaveBeenCalledTimes(1);
  const cancelled = githubProjectResult('cancelled');
  operation.resolve(cancelled);
  expect(await pending).toBe(cancelled);
  expect(flow.refresh).toHaveBeenCalledWith(flow.root, requestId);
  expect(flow.sender.listenerCount('destroyed')).toBe(0);
});

test('invalid project requests never call the service or attach a destroyed listener', async () => {
  const flow = fixture();
  const invalid = [undefined, null, 'fixture-request', [], {}, { command }, { id: 7, command }, { id: 'invalid', command }, { id: requestId }];
  for (const value of invalid) {
    expect(await flow.invoke(value)).toEqual(githubProjectResult('invalid_request'));
    expect(flow.create).not.toHaveBeenCalled();
    expect(flow.run).not.toHaveBeenCalled();
    expect(flow.refresh).not.toHaveBeenCalled();
    expect(flow.once).not.toHaveBeenCalled();
    expect(flow.removeListener).not.toHaveBeenCalled();
  }
});
