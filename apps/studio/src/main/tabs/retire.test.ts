import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'bun:test';
import { cleanupTempFixtures, makeStateRoot, makeWorkspaceRoot, restoreWorkspaceRoot } from '@studio/fixtures';
import { rememberProject, resetWorkspaceCache } from '../workspace/store.js';
import { retireWorktree } from './retire.js';

afterAll(() => {
  restoreWorkspaceRoot();
  cleanupTempFixtures();
});

function registered(name: string, placement?: 'in-place'): string {
  const root = makeWorkspaceRoot({ name: `retire-${name}` });
  process.env['STUDIO_WORKSPACE_ROOT'] = root;
  process.env['STUDIO_STATE_ROOT'] = makeStateRoot({ name: `retire-${name}` });
  resetWorkspaceCache();
  const workspacePath = join(root, 'fixture', name);
  mkdirSync(workspacePath, { recursive: true });
  rememberProject({
    workspacePath,
    workspaceName: name,
    branchName: 'main',
    baseBranch: 'main',
    sourceRepoName: name,
    sourcePath: workspacePath,
    sourceRepoRoot: workspacePath,
    repoIdentity: `fixture/${name}`,
    copiedEnvFiles: [],
    ...(placement === undefined ? {} : { placement }),
  });
  return workspacePath;
}

describe('closing a tab (ONL-3462)', () => {
  it("ends nothing running in a folder shown in place, and still sweeps Onlook's own worktree", () => {
    const swept: string[] = [];
    const sweep = (worktree: string): Promise<number> => {
      swept.push(worktree);
      return Promise.resolve(0);
    };
    const inPlace = registered('in-place', 'in-place');
    retireWorktree(inPlace, sweep);
    const made = registered('made');
    retireWorktree(made, sweep);

    expect(swept).toEqual([made]);
  });
});
