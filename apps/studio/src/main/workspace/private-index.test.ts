import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, spyOn } from 'bun:test';
import * as wsl from '../env/wsl.js';
import { cleanupTempFixtures, gitOutput, makeDirWithFiles, makeGitRepo } from '@studio/fixtures';
import { git } from './git.js';
import { createPrivateIndex, removeAbandonedIndexes } from './private-index.js';

afterAll(cleanupTempFixtures);

it('copies the real stat cache and expands a split index privately', async () => {
  const repo = makeGitRepo({ name: 'seed-private-index', seedFile: 'page.txt', seedContent: 'before\n' });
  gitOutput(repo.path, ['update-index', '--split-index']);
  const sourcePath = gitOutput(repo.path, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
  const source = readFileSync(sourcePath);
  let seeded = false;
  const index = await createPrivateIndex(repo.path, async (cwd, args, options) => {
    if (args.includes('--no-split-index')) {
      expect(readFileSync(options!.env!['GIT_INDEX_FILE']!)).toEqual(source);
      seeded = true;
    }
    return git(cwd, args, options);
  }, true);
  try {
    expect(seeded).toBe(true);
    const before = await index.capture();
    writeFileSync(join(repo.path, 'page.txt'), 'after\n');
    const after = await index.capture();
    expect(await index.run(['diff-tree', '--name-only', '-r', before, after])).toBe('page.txt');
    expect(readFileSync(sourcePath)).toEqual(source);
  } finally { await index.close(); }
});

it('clears skip-worktree and assume-unchanged only on the private copy', async () => {
  const repo = makeGitRepo({ name: 'private-index-flags', seedFile: 'page.txt', seedContent: 'before\n' });
  writeFileSync(join(repo.path, 'skip.txt'), 'before\n');
  gitOutput(repo.path, ['add', 'skip.txt']);
  gitOutput(repo.path, ['commit', '--quiet', '-m', 'Seed files']);
  gitOutput(repo.path, ['update-index', '--assume-unchanged', 'page.txt']);
  gitOutput(repo.path, ['update-index', '--skip-worktree', 'skip.txt']);
  const original = gitOutput(repo.path, ['ls-files', '-v']);
  const index = await createPrivateIndex(repo.path, git, true);
  try {
    const before = await index.capture();
    writeFileSync(join(repo.path, 'page.txt'), 'after\n');
    writeFileSync(join(repo.path, 'skip.txt'), 'after\n');
    const after = await index.capture();
    expect(await index.run(['diff-tree', '--name-only', '-r', before, after])).toBe('page.txt\nskip.txt');
    expect(gitOutput(repo.path, ['ls-files', '-v'])).toBe(original);
  } finally { await index.close(); }
});

it.each([false, true])('overrides compression and index flags only for private objects: %s', async (privateObjects) => {
  const repo = makeGitRepo({ name: 'private-index-copy-config', remote: false });
  gitOutput(repo.path, ['config', 'core.looseCompression', '9']);
  gitOutput(repo.path, ['config', 'core.ignoreStat', 'true']);
  gitOutput(repo.path, ['update-index', '--assume-unchanged', 'index.js']);
  const commands: string[][] = [];
  const index = await createPrivateIndex(repo.path, async (cwd, args, options) => {
    commands.push(args);
    return git(cwd, args, options);
  }, privateObjects);
  try {
    expect(await index.run(['config', '--get', 'core.looseCompression'])).toBe(privateObjects ? '0' : '9');
    expect(await index.run(['config', '--get', 'core.ignoreStat'])).toBe(privateObjects ? 'false' : 'true');
    expect(commands.some(args => args.includes('ls-files'))).toBe(privateObjects);
    expect(commands.some(args => args.includes('--no-assume-unchanged'))).toBe(privateObjects);
    expect(commands.some(args => args.includes('--no-split-index'))).toBe(privateObjects);
    expect(commands.filter(args => args.includes('--cached')).length).toBe(privateObjects ? 1 : 0);
    await index.capture(!privateObjects);
    await index.capture(!privateObjects);
    expect(commands.filter(args => args.includes('--cached')).length).toBe(privateObjects ? 1 : 2);
  } finally { await index.close(); }
});

it('ignores cleanup scan failures', async () => {
  const parent = makeDirWithFiles({ name: 'private-index-scan-failure', files: { 'not-a-directory': 'unmanaged' } });
  await expect(removeAbandonedIndexes(join(parent, 'missing'))).resolves.toBeUndefined();
  await expect(removeAbandonedIndexes(join(parent, 'not-a-directory'))).resolves.toBeUndefined();
});

it.each(['studio-private-index-', 'studio-copy-index-'])('reclaims only abandoned marked indexes and leaves live owners and unrelated folders alone (%s)', async (prefix) => {
  const parent = makeDirWithFiles({ name: 'private-index-cleanup', files: {} });
  const abandoned = join(parent, `${prefix}2147483646-abcdef`);
  const live = join(parent, `${prefix}${process.pid}-ghijkl`);
  const unmarked = join(parent, `${prefix}2147483646-mnopqr`);
  const mismatched = join(parent, `${prefix}2147483646-ghimno`);
  const invalidPid = join(parent, `${prefix}999999999999999999999999-abcdef`);
  const target = join(parent, 'unrelated');
  for (const directory of [abandoned, live, unmarked, mismatched, invalidPid, target]) mkdirSync(directory);
  writeFileSync(join(abandoned, 'owner'), '2147483646');
  writeFileSync(join(live, 'owner'), String(process.pid));
  writeFileSync(join(mismatched, 'owner'), String(process.pid));
  writeFileSync(join(invalidPid, 'owner'), '999999999999999999999999');
  const linked = join(parent, `${prefix}2147483646-stuvwx`);
  symlinkSync(target, linked);
  await removeAbandonedIndexes(parent);
  expect(existsSync(abandoned)).toBe(false);
  expect(existsSync(live)).toBe(true);
  expect(existsSync(unmarked)).toBe(true);
  expect(existsSync(mismatched)).toBe(true);
  expect(existsSync(invalidPid)).toBe(true);
  expect(existsSync(linked)).toBe(true);
  expect(existsSync(target)).toBe(true);
});

it('reclaims ownerless legacy copy indexes only from before this boot and with only Git index files', async () => {
  const repo = makeGitRepo({ name: 'legacy-copy-index-cleanup', remote: false });
  const source = gitOutput(repo.path, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
  const abandoned = join(repo.root, 'studio-copy-index-abcdef');
  const recent = join(repo.root, 'studio-copy-index-ghijkl');
  const unrelated = join(repo.root, 'studio-copy-index-mnopqr');
  const invalid = join(repo.root, 'studio-copy-index-stuvwx');
  const linkedIndex = join(repo.root, 'studio-copy-index-xyzABC');
  const unmarkedPrivate = join(repo.root, 'studio-private-index-abcdef');
  const empty = join(repo.root, 'studio-copy-index-UVWXYZ');
  for (const directory of [abandoned, recent, unrelated, invalid, linkedIndex, unmarkedPrivate, empty]) mkdirSync(directory);
  for (const directory of [abandoned, recent, unrelated, unmarkedPrivate]) copyFileSync(source, join(directory, 'index'));
  writeFileSync(join(abandoned, 'index.lock'), 'interrupted write');
  writeFileSync(join(unrelated, 'keep.txt'), 'unmanaged');
  writeFileSync(join(invalid, 'index'), 'not a Git index');
  symlinkSync(source, join(linkedIndex, 'index'));
  for (const directory of [abandoned, unrelated, invalid, linkedIndex, unmarkedPrivate, empty]) utimesSync(directory, 1, 1);
  await removeAbandonedIndexes(repo.root);
  expect(existsSync(abandoned)).toBe(false);
  for (const directory of [recent, unrelated, invalid, linkedIndex, unmarkedPrivate, empty]) expect(existsSync(directory)).toBe(true);
  expect(existsSync(source)).toBe(true);
});

it('sweeps project-adjacent indexes on the next normal project index creation without changing TMPDIR', async () => {
  const repo = makeGitRepo({ name: 'adjacent-index-cleanup', remote: false });
  const originalTmpdir = process.env['TMPDIR'];
  const abandoned = join(repo.root, 'studio-private-index-2147483646-abcdef');
  const copy = join(repo.root, 'studio-copy-index-2147483646-ghijkl');
  const legacy = join(repo.root, 'studio-copy-index-mnopqr');
  const unmanaged = join(repo.root, 'studio-copy-index-stuvwx');
  for (const directory of [abandoned, copy, legacy, unmanaged]) mkdirSync(directory);
  for (const directory of [abandoned, copy]) writeFileSync(join(directory, 'owner'), '2147483646');
  copyFileSync(gitOutput(repo.path, ['rev-parse', '--path-format=absolute', '--git-path', 'index']), join(legacy, 'index'));
  utimesSync(legacy, 1, 1);
  writeFileSync(join(unmanaged, 'keep.txt'), 'unmanaged');
  const index = await createPrivateIndex(repo.path, git, false);
  try {
    expect(existsSync(abandoned)).toBe(false);
    expect(existsSync(copy)).toBe(false);
    expect(existsSync(legacy)).toBe(false);
    expect(existsSync(unmanaged)).toBe(true);
    expect(process.env['TMPDIR']).toBe(originalTmpdir);
  } finally { await index.close(); }
});

it.each([false, true])('sweeps abandoned PID copy and private indexes in OS tmpdir on the next index creation, adjacent: %s', async (adjacent) => {
  const repo = makeGitRepo({ name: 'os-temp-index-cleanup', remote: false });
  const directories = ['studio-private-index-', 'studio-copy-index-'].map(prefix => mkdtempSync(join(tmpdir(), `${prefix}2147483646-`)));
  const project = adjacent ? spyOn(wsl, 'wslProject').mockReturnValue({ distro: 'test', linuxPath: '/project', hostPath: repo.path }) : undefined;
  try {
    for (const directory of directories) writeFileSync(join(directory, 'owner'), '2147483646');
    const source = join(repo.path, '.git', 'index');
    const index = await createPrivateIndex(repo.path, adjacent ? async () => ({ ok: true, out: source, err: '', exitCode: 0, timedOut: false, missing: false }) : git, false);
    try {
      for (const directory of directories) expect(existsSync(directory)).toBe(false);
    } finally { await index.close(); }
  } finally {
    project?.mockRestore();
    for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  }
});
