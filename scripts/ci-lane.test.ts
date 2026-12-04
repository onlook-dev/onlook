import { afterAll, describe, expect, it, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTempFixtures, makeDirWithFiles } from '@studio/fixtures';
import { TEST, chooseLane, laneFor } from './ci-lane';

afterAll(() => cleanupTempFixtures());

const WINDOWS = 'node --test apps/studio/src/main/env/wsl.pty.ts && bun test ./apps/studio/src/main/github-import/clone.test.ts';

function repo(files: Record<string, string> = {}): string {
  return makeDirWithFiles({ files: {
    'package.json': JSON.stringify({ scripts: { 'test:windows': WINDOWS } }),
    'README.md': '# Readme\n',
    'docs/guide.md': '# Guide\n',
    'apps/studio/src/main/app.ts': 'export const app = 1;\n',
    'apps/studio/src/main/app.test.ts': 'test\n',
    'apps/studio/src/main/other.test.ts': 'test\n',
    'apps/studio/src/main/term.pty.ts': 'test\n',
    'apps/studio/src/main/env/wsl.pty.ts': 'test\n',
    'apps/studio/src/main/github-import/clone.test.ts': 'test\n',
    'scripts/source-build.test.ts': "read('docs/guide.md')\n",
    'packages/ui/src/view.spec.tsx': 'test\n',
    ...files,
  } });
}

describe('the light lane', () => {
  it('takes a docs-only change and runs only the tests that name a changed doc', () => {
    expect(chooseLane(['README.md', 'docs/guide.md'], repo())).toEqual({
      lane: 'light',
      reason: 'only docs and tests changed',
      unit: ['scripts/source-build.test.ts'],
      pty: [],
    });
  });

  it('runs each touched test file under the runner that runs it in full CI', () => {
    const lane = chooseLane(['apps/studio/src/main/app.test.ts', 'apps/studio/src/main/term.pty.ts', 'packages/ui/src/view.spec.tsx'], repo());
    expect(lane).toMatchObject({ lane: 'light', unit: ['apps/studio/src/main/app.test.ts', 'packages/ui/src/view.spec.tsx'], pty: ['apps/studio/src/main/term.pty.ts'] });
  });

  it('runs the test that owns a changed snapshot', () => {
    expect(chooseLane(['apps/studio/src/main/__snapshots__/app.test.ts.snap'], repo())).toMatchObject({ lane: 'light', unit: ['apps/studio/src/main/app.test.ts'] });
  });

  it('runs nothing for a deleted test file', () => {
    expect(chooseLane(['apps/studio/src/main/gone.test.ts', 'apps/studio/src/main/gone.pty.ts'], repo())).toMatchObject({ lane: 'light', unit: [], pty: [] });
  });
});

describe('the full lane', () => {
  const cases: [string, string[]][] = [
    ['product source', ['README.md', 'apps/studio/src/main/app.ts']],
    ['a manifest', ['package.json']],
    ['the lockfile', ['bun.lock']],
    ['a workflow', ['.github/workflows/ci.yml']],
    ['a shared test helper', ['tests/apparatus/src/site.ts']],
    ['a fixture beside a test', ['apps/studio/src/main/canvas/fixtures/page.tsx']],
    ['a non-Markdown doc', ['NOTICE']],
    ['an MDX page', ['docs/page.mdx']],
    ['a test the Windows runner runs', ['apps/studio/src/main/env/wsl.pty.ts']],
    ['a Bun test the Windows runner runs', ['apps/studio/src/main/github-import/clone.test.ts']],
    ['a path with a space', ['docs/my guide.md']],
    ['a path with a newline', ['docs/a\nlane=light.md']],
    ['no changed files', []],
  ];
  for (const [name, changed] of cases) {
    it(`takes ${name}`, () => {
      expect(chooseLane(changed, repo()).lane).toBe('full');
    });
  }

  it('takes every run that is not a pull request', () => {
    for (const event of ['push', 'workflow_dispatch', undefined]) {
      expect(laneFor(event, repo(), () => ['README.md']).lane).toBe('full');
    }
    expect(laneFor('pull_request', repo(), () => ['README.md']).lane).toBe('light');
  });

  it('takes any error while reading the change', () => {
    const lane = laneFor('pull_request', repo(), () => { throw new Error('shallow clone'); });
    expect(lane).toMatchObject({ lane: 'full', reason: 'the changed files could not be read: shallow clone' });
    const broken = repo({ 'package.json': '{' });
    expect(laneFor('pull_request', broken, () => ['README.md']).lane).toBe('full');
  });
});

describe('the changed files of a pull request merge commit', () => {
  function git(root: string, ...args: string[]): string {
    return execFileSync('git', ['-c', 'user.name=CI', '-c', 'user.email=ci@example.com', '-c', 'commit.gpgsign=false', ...args], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
    });
  }

  function pullRequest(change: (root: string) => void): string {
    const root = repo();
    git(root, 'init', '--quiet', '--initial-branch=main');
    git(root, 'add', '-A');
    git(root, 'commit', '--quiet', '-m', 'base');
    git(root, 'switch', '--quiet', '-c', 'topic');
    change(root);
    git(root, 'add', '-A');
    git(root, 'commit', '--quiet', '-m', 'topic');
    git(root, 'switch', '--quiet', 'main');
    writeFileSync(join(root, 'apps/studio/src/main/base.ts'), 'export const base = 1;\n');
    git(root, 'add', '-A');
    git(root, 'commit', '--quiet', '-m', 'main moves on');
    git(root, 'merge', '--quiet', '--no-ff', '-m', 'merge', 'topic');
    return root;
  }

  it('compares the merge commit with the base it merges into', () => {
    const root = pullRequest((dir) => writeFileSync(join(dir, 'docs/guide.md'), '# Guide, edited\n'));
    expect(laneFor('pull_request', root)).toMatchObject({ lane: 'light', unit: ['scripts/source-build.test.ts'] });
  });

  it('sees both sides of a rename', () => {
    const root = pullRequest((dir) => renameSync(join(dir, 'apps/studio/src/main/app.ts'), join(dir, 'apps/studio/src/main/app.md')));
    expect(laneFor('pull_request', root).lane).toBe('full');
  });

  it('takes the full lane when HEAD is not a merge commit', () => {
    const root = pullRequest((dir) => rmSync(join(dir, 'README.md')));
    git(root, 'reset', '--quiet', '--hard', 'HEAD^1');
    expect(laneFor('pull_request', root)).toMatchObject({ lane: 'full' });
  });
});

test('no source file imports a file the light lane treats as a test', () => {
  const root = join(import.meta.dirname, '..');
  const specifier = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g;
  const imports: string[] = [];
  for (const dir of ['apps', 'packages', 'scripts', 'tests']) {
    for (const file of new Bun.Glob('**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}').scanSync({ cwd: join(root, dir), onlyFiles: true })) {
      if (file.split('/').includes('node_modules') || TEST.test(file)) continue;
      for (const match of readFileSync(join(root, dir, file), 'utf8').matchAll(specifier)) {
        const target = match[1]!;
        if (TEST.test(target) || TEST.test(`${target}.ts`)) imports.push(`${dir}/${file} -> ${target}`);
      }
    }
  }
  expect(imports).toEqual([]);
});
