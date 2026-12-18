import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTempFixtures, makeDirWithFiles, makeStateRoot, makeWorkspaceRoot, restoreWorkspaceRoot } from '@studio/fixtures';
import { forgetProject, rememberProject, resetWorkspaceCache, workspacePathFor } from '../workspace/store.js';
import { seatedTabs } from './test-support.js';

const enteringStateRoot = process.env['STUDIO_STATE_ROOT'];
const repoIdentity = 'github.com/a/shop';
const link = { repoIdentity, workspaceName: 'shop' };

function folder(at = join(makeDirWithFiles({ name: 'opener' }), 'shop'), lastOpenedAt = '2026-01-01T00:00:00.000Z'): string {
  mkdirSync(at, { recursive: true });
  rememberProject({
    workspacePath: at, workspaceName: 'shop', branchName: 'main', baseBranch: 'main', sourceRepoName: 'shop',
    sourcePath: at, sourceRepoRoot: at, repoIdentity, copiedEnvFiles: [], lastOpenedAt,
  });
  return at;
}

function tabs() {
  const host = seatedTabs({ persistWindows: () => undefined });
  host.activate = (id: string) => { host.activeId = id; };
  return {
    reveal: (path: string): boolean => host.revealWorkspace(path),
    follow: (): boolean => host.revealLink(link),
    front: (): string | undefined => host.tabById(host.activeId)?.workspacePath,
    count: (): number => host.order.length,
  };
}

beforeEach(() => {
  process.env['STUDIO_WORKSPACE_ROOT'] = makeWorkspaceRoot({ name: 'opener-ws' });
  process.env['STUDIO_STATE_ROOT'] = makeStateRoot({ name: 'opener-state' });
  resetWorkspaceCache();
});

afterAll(() => {
  restoreWorkspaceRoot();
  if (enteringStateRoot === undefined) delete process.env['STUDIO_STATE_ROOT'];
  else process.env['STUDIO_STATE_ROOT'] = enteringStateRoot;
  resetWorkspaceCache();
  cleanupTempFixtures();
});

describe('two Projects of one repository with the same folder name (ONL-3670)', () => {
  it('each open in a tab of their own, and each comes back to the front by its path', () => {
    const [a, b] = [folder(), folder()];
    const t = tabs();
    for (const path of [a, b, a, b]) {
      expect(t.reveal(path)).toBe(true);
      expect(t.front()).toBe(path);
    }
    expect(t.count()).toBe(2);
  });

  it('a path Onlook does not hold opens nothing, though a Project shares its name', () => {
    const [a, b] = [folder(), folder()];
    forgetProject(b);
    const t = tabs();
    t.reveal(a);
    expect(t.reveal(b)).toBe(false);
    expect(t.front()).toBe(a);
  });

  it('a chat link, which names no path, reaches the Project Onlook made, not the folder already open', () => {
    const made = folder(workspacePathFor(repoIdentity, 'shop'));
    const elsewhere = folder(undefined, '2026-01-02T00:00:00.000Z');
    const t = tabs();
    t.reveal(elsewhere);
    expect(t.follow()).toBe(true);
    expect(t.front()).toBe(made);
  });

  it('a chat link reaches the one opened last when Onlook made neither', () => {
    folder(undefined, '2026-01-01T00:00:00.000Z');
    const latest = folder(undefined, '2026-01-03T00:00:00.000Z');
    folder(undefined, '2026-01-02T00:00:00.000Z');
    const t = tabs();
    expect(t.follow()).toBe(true);
    expect(t.front()).toBe(latest);
  });
});

it('a chat link to the one Project of its name opens it, then comes back to the same tab', () => {
  const only = folder();
  const t = tabs();
  expect(t.follow()).toBe(true);
  expect(t.follow()).toBe(true);
  expect(t.front()).toBe(only);
  expect(t.count()).toBe(1);
});

it('a chat link to a Project Onlook no longer holds opens nothing', () => {
  forgetProject(folder());
  expect(tabs().follow()).toBe(false);
});
