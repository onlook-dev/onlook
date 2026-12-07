import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, expect, it } from 'bun:test';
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

it('reclaims only abandoned marked indexes and leaves live owners and unrelated folders alone', async () => {
  const parent = makeDirWithFiles({ name: 'private-index-cleanup', files: {} });
  const abandoned = join(parent, 'studio-private-index-2147483646-abcdef');
  const live = join(parent, `studio-private-index-${process.pid}-ghijkl`);
  const unmarked = join(parent, 'studio-private-index-2147483646-mnopqr');
  const target = join(parent, 'unrelated');
  for (const directory of [abandoned, live, unmarked, target]) mkdirSync(directory);
  writeFileSync(join(abandoned, 'owner'), '2147483646');
  writeFileSync(join(live, 'owner'), String(process.pid));
  symlinkSync(target, join(parent, 'studio-private-index-2147483646-stuvwx'));
  await removeAbandonedIndexes(parent);
  expect(existsSync(abandoned)).toBe(false);
  expect(existsSync(live)).toBe(true);
  expect(existsSync(unmarked)).toBe(true);
  expect(existsSync(target)).toBe(true);
});
