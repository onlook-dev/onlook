import { expect, mock, spyOn, test } from 'bun:test';
import electron from 'electron';
import * as childProcess from 'node:child_process';

mock.module('../tabs/host.js', () => ({ tabHost: () => undefined }));
const { createInputReader, createListenerCache } = await import('./read.js');

test('a port’s listener is looked up once, again only when that process has gone, and an unknown one at most every 30 s', async () => {
  const asked: number[] = [];
  let pid: number | undefined = 500;
  const listeners = createListenerCache(async (port) => {
    asked.push(port);
    return pid;
  });

  expect([...await listeners([3000], new Set([500]), 0)]).toEqual([[3000, 500]]);
  await listeners([3000], new Set([500]), 5_000);
  expect(asked).toEqual([3000]);

  pid = undefined;
  expect([...await listeners([3000], new Set(), 10_000)]).toEqual([]);
  await listeners([3000], new Set(), 15_000);
  expect(asked).toEqual([3000, 3000]);
  await listeners([3000], new Set(), 40_001);
  expect(asked).toEqual([3000, 3000, 3000]);
});

const SPAWN_MEMBERS = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'] as const;

test('a reading starts no child process where Onlook reads no process list', async () => {
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const realMetrics = Object.getOwnPropertyDescriptor(electron.app, 'getAppMetrics');
  const started: string[] = [];
  const spies = SPAWN_MEMBERS.map((member) => spyOn(childProcess, member).mockImplementation(((file: string) => {
    started.push(`${member} ${String(file)}`);
    throw new Error(`a reading started ${member}`);
  }) as never));
  Object.assign(electron.app, {
    getAppMetrics: () => [{ pid: 900000, type: 'Browser', memory: { workingSetSize: 1024 }, cpu: { cumulativeCPUUsage: 1 } }],
  });
  Object.defineProperty(process, 'platform', { ...realPlatform, value: 'win32' });
  try {
    const inputs = await createInputReader()();
    expect(started).toEqual([]);
    expect(inputs).toMatchObject({ hasProcessList: false, ps: [], servers: [] });
    expect(inputs.electron.map((entry) => entry.pid)).toEqual([900000]);
  } finally {
    Object.defineProperty(process, 'platform', realPlatform);
    for (const spy of spies) spy.mockRestore();
    if (realMetrics === undefined) Reflect.deleteProperty(electron.app, 'getAppMetrics');
    else Object.defineProperty(electron.app, 'getAppMetrics', realMetrics);
  }
});
