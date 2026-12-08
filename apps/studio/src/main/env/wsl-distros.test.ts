import { expect, test } from 'bun:test';
import { listWslDistributions, openWslDistribution, parseWslDistributionList } from './wsl-distros.js';

test('reads UTF-16LE and UTF-8 distribution names, preserving spelling and deduplicating aliases', () => {
  const list = 'Ubuntu-24.04\r\nDebian\r\nUbuntu-24.04\r\nubuntu-24.04\r\n開発環境\r\n';
  for (const buffer of [Buffer.from(list), Buffer.from(list, 'utf16le'), Buffer.from('\uFEFF' + list, 'utf16le')]) {
    expect(parseWslDistributionList(buffer)).toEqual(['Ubuntu-24.04', 'Debian', '開発環境']);
  }
  expect(parseWslDistributionList(Buffer.from('\n.\n..\nbad/name\nbad\\name\nbad:share\n'))).toEqual([]);
});

test('discovers installed distros only on Windows and tolerates an unavailable WSL service', async () => {
  const calls: string[][] = [];
  const run = async (args: readonly string[]) => {
    calls.push([...args]);
    return Buffer.from('Ubuntu\r\n', 'utf16le');
  };
  expect(await listWslDistributions('darwin', run)).toEqual([]);
  expect(calls).toEqual([]);
  expect(await listWslDistributions('win32', run)).toEqual(['Ubuntu']);
  expect(calls).toEqual([['--list', '--quiet']]);
  expect(await listWslDistributions('win32', async () => { throw new Error('not installed'); })).toEqual([]);
});

test('starts only the selected distro and tries the modern and legacy share roots', async () => {
  const args: string[][] = [];
  const paths: string[] = [];
  const run = async (value: readonly string[]) => { args.push([...value]); return Buffer.alloc(0); };
  const result = await openWslDistribution('Ubuntu Test', run, async path => { paths.push(path); return path.includes('wsl$'); });
  expect(args).toEqual([['--distribution', 'Ubuntu Test', '--cd', '/', '--exec', '/bin/true']]);
  expect(paths).toEqual(['\\\\wsl.localhost\\Ubuntu Test\\', '\\\\wsl$\\Ubuntu Test\\']);
  expect(result).toBe(paths[1]);
  expect(await openWslDistribution('Ubuntu', async () => { throw new Error('not running'); }, async () => { throw new Error('must not probe'); })).toBeUndefined();
  expect(await openWslDistribution('Ubuntu', run, async () => false)).toBeUndefined();
});

test('opening a saved WSL project retries only its registered distribution when the share is unavailable', async () => {
  const { prepareWslProjectOpen } = await import('./wsl-distros.js');
  const { wslProject } = await import('./wsl.js');
  const path = '\\\\wsl$\\Ubuntu\\home\\me\\app';
  const runtime = (value: string | undefined) => wslProject(value, 'win32', true);
  const started: string[] = [];
  let available = false;
  const exists = async () => available;
  const start = async (name: string) => { started.push(name); available = true; return 'root'; };
  expect(await prepareWslProjectOpen(path, exists, start, runtime)).toBe(true);
  expect(started).toEqual(['ubuntu']);
  expect(await prepareWslProjectOpen(path, exists, start, runtime)).toBe(true);
  expect(started).toEqual(['ubuntu']);
  expect(await prepareWslProjectOpen(path, async () => false, async () => undefined, runtime)).toBe(false);
  expect(await prepareWslProjectOpen(path, exists, start, () => undefined)).toBe(false);
});
