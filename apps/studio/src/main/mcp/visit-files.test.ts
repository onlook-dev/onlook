import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'bun:test';
import { cleanupTempFixtures, gitOutput, makeDirWithFiles, makeGitRepo } from '@studio/fixtures';
import { watchVisitFiles } from './visit-files.js';

afterAll(cleanupTempFixtures);

function entries(path: string): string[] {
  return readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
    const child = join(path, entry.name);
    return entry.isDirectory() ? entries(child) : [`${child}:${createHash('sha256').update(readFileSync(child)).digest('hex')}`];
  }).sort();
}

const privateIndexes = (): string[] => readdirSync(tmpdir()).filter((name) => name.startsWith(`studio-private-index-${process.pid}-`));

it('counts a file written outside Onlook during the visit, and leaves the repository and its temp files as they were', async () => {
  const repo = makeGitRepo({ name: 'visit-files', seedFile: 'page.txt', seedContent: 'Before\n', remote: false });
  writeFileSync(join(repo.path, '.gitignore'), 'node_modules\nignored.txt\n');
  gitOutput(repo.path, ['commit', '--quiet', '-am', 'ignore']);
  const gitDir = join(repo.path, '.git');
  expect(gitOutput(repo.path, ['status', '--porcelain'])).toBe('');
  const gitBefore = entries(gitDir);
  const indexesBefore = privateIndexes();

  const watch = watchVisitFiles(repo.path);
  expect(watch).toBeDefined();
  await watch!.started;
  writeFileSync(join(repo.path, 'hero.tsx'), 'export const Hero = () => null;\nexport default Hero;\n');
  writeFileSync(join(repo.path, 'ignored.txt'), 'not counted\n');
  mkdirSync(join(repo.path, 'node_modules'));
  writeFileSync(join(repo.path, 'node_modules', 'dependency.js'), 'not counted\n');
  const statusWritten = gitOutput(repo.path, ['status', '--porcelain']);

  expect(await watch!.end()).toEqual({ files_changed: 1, lines_added: 2, lines_removed: 0 });
  expect(entries(gitDir)).toEqual(gitBefore);
  expect(gitOutput(repo.path, ['status', '--porcelain'])).toBe(statusWritten);
  expect(privateIndexes()).toEqual(indexesBefore);
});

it('sees nothing in a folder that is not a git repository', () => {
  expect(watchVisitFiles(makeDirWithFiles({ name: 'visit-no-git' }))).toBeUndefined();
});

it('sees nothing in a repository with no commit yet', async () => {
  const folder = makeDirWithFiles({ name: 'visit-no-commit', files: { 'index.html': '<h1>Hi</h1>\n' } });
  gitOutput(folder, ['init', '--quiet', '-b', 'main']);
  const watch = watchVisitFiles(folder);
  writeFileSync(join(folder, 'page.html'), 'new\n');
  expect(await watch!.end()).toBeUndefined();
});

it('gives the watch up without a second look, and removes its temp files', async () => {
  const repo = makeGitRepo({ name: 'visit-close', remote: false });
  const indexesBefore = privateIndexes();
  const watch = watchVisitFiles(repo.path)!;
  await watch.started;
  expect(privateIndexes().length).toBe(indexesBefore.length + 1);
  await watch.close();
  expect(privateIndexes()).toEqual(indexesBefore);
  expect(await watch.end()).toBeUndefined();
});
