import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, expect, it } from 'bun:test';
import { cleanupTempFixtures, gitOutput, makeGitRepo } from '@studio/fixtures';
import { git } from '../workspace/git.js';
import { TurnFileIndex } from './turn-file-index.js';

afterAll(cleanupTempFixtures);

it('does not retry failed index initialization on a later capture', async () => {
  const repo = makeGitRepo({ name: 'unavailable-turn-index', seedFile: 'page.txt' });
  const commands: string[][] = [];
  const index = new TurnFileIndex(repo.path, async (_cwd, args) => {
    commands.push(args);
    return { ok: false, out: '', err: 'unavailable', timedOut: false, missing: false, exitCode: 1 };
  });
  try {
    await expect(index.capture()).rejects.toThrow('Cannot read turn files');
    await expect(index.capture()).rejects.toThrow('Turn files unavailable');
    expect(commands).toEqual([['rev-parse', '--path-format=absolute', '--git-path', 'objects']]);
  } finally {
    await index.close();
  }
});

it('cleans private storage after closing during an in-flight capture', async () => {
  const repo = makeGitRepo({ name: 'closing-turn-index', seedFile: 'page.txt' });
  const entered = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  const index = new TurnFileIndex(repo.path, async (cwd, args, options) => {
    if (args.includes('add')) {
      entered.resolve(dirname(options!.env!['GIT_INDEX_FILE']!));
      await release.promise;
    }
    return git(cwd, args, options);
  });
  const capture = index.capture();
  const directory = await entered.promise;
  const closing = index.close();
  expect(existsSync(directory)).toBe(true);
  await expect(index.capture()).rejects.toThrow('closed');
  release.resolve();
  await capture;
  await closing;
  expect(existsSync(directory)).toBe(false);
});

function entries(path: string): string[] {
  return readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
    const child = join(path, entry.name);
    return entry.isDirectory() ? entries(child) : [`${child}:${statSync(child).size}`];
  }).sort();
}

it('retains a private stat-cached index and keeps the project index and object store unchanged', async () => {
  const repo = makeGitRepo({ name: 'private-turn-index', seedFile: 'page.txt', seedContent: 'Before\n' });
  writeFileSync(join(repo.path, 'asset.bin'), Buffer.alloc(1024 * 1024, 71));
  utimesSync(join(repo.path, 'asset.bin'), new Date('2020-01-01'), new Date('2020-01-01'));
  writeFileSync(join(repo.path, '.gitignore'), 'ignored.txt\npage.txt\n');
  writeFileSync(join(repo.path, 'ignored.txt'), 'ignored\n');
  mkdirSync(join(repo.path, 'node_modules'));
  writeFileSync(join(repo.path, 'node_modules', 'dependency.txt'), 'dependency\n');
  const realIndex = gitOutput(repo.path, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
  const objects = gitOutput(repo.path, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']);
  const beforeIndex = readFileSync(realIndex);
  const beforeObjects = entries(objects);
  const commands: { args: string[]; env: Record<string, string> | undefined }[] = [];
  let afterAdd: (() => void) | undefined;
  const index = new TurnFileIndex(repo.path, async (cwd, args, options) => {
    commands.push({ args, env: options?.env });
    const result = await git(cwd, args, options);
    if (args.includes('add')) afterAdd?.();
    return result;
  });
  let privateIndex: string | undefined;
  try {
    const baseline = await index.capture();
    const assetId = gitOutput(repo.path, ['hash-object', '--no-filters', 'asset.bin']);
    const privateObjects = commands.find(({ env }) => env?.['GIT_OBJECT_DIRECTORY'])!.env!['GIT_OBJECT_DIRECTORY']!;
    const assetObject = join(privateObjects, assetId.slice(0, 2), assetId.slice(2));
    expect(existsSync(assetObject)).toBe(true);
    const cachedAsset = readFileSync(assetObject);
    unlinkSync(assetObject);
    afterAdd = () => {
      expect(existsSync(assetObject)).toBe(false);
      writeFileSync(assetObject, cachedAsset);
      afterAdd = undefined;
    };
    const boundary = commands.length;
    expect(await index.capture()).toBe(baseline);
    expect(commands.filter(({ args }) => args.includes('rev-parse')).every(({ args }) => args[0] === 'rev-parse')).toBe(true);
    expect(commands.slice(boundary).map(({ args }) => args.slice(6, 8))).toEqual([['add', '-A'], ['write-tree']]);
    expect(commands.some(({ args }) => args.includes('--renormalize'))).toBe(false);
    const privatePaths = new Set(commands.flatMap(({ env }) => env?.['GIT_INDEX_FILE'] ?? []));
    expect(privatePaths.size).toBe(1);
    privateIndex = [...privatePaths][0];
    expect(privateIndex).not.toBe(realIndex);
    writeFileSync(join(repo.path, 'page.txt'), 'After\n');
    writeFileSync(join(repo.path, 'new.txt'), 'New\n');
    const final = await index.capture();
    const comparison = await index.compare(baseline, final);
    expect(comparison).toContain('page.txt');
    expect(comparison).toContain('new.txt');
    expect(comparison).not.toContain('asset.bin');
    expect(comparison).not.toContain('ignored.txt');
    expect(comparison).not.toContain('dependency.txt');
    expect(readFileSync(realIndex)).toEqual(beforeIndex);
    expect(entries(objects)).toEqual(beforeObjects);
  } finally {
    await index.close();
  }
  expect(existsSync(dirname(privateIndex!))).toBe(false);
  await expect(index.capture()).rejects.toThrow('closed');
});
