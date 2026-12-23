import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'bun:test';
import { cleanupTempFixtures, makeWorkspaceRoot, restoreWorkspaceRoot } from '@studio/fixtures';
import { forgetGitStatusRow, gitStatusRowFor, listGitStatusRows, resetGitStatusCache } from './store.js';

afterAll(() => {
  restoreWorkspaceRoot();
  cleanupTempFixtures();
});

function useOwnWorkspaceRoot(name: string): string {
  const root = makeWorkspaceRoot({ name: `git-status-${name}` });
  process.env['STUDIO_WORKSPACE_ROOT'] = root;
  resetGitStatusCache();
  return root;
}

describe('the git-status registry — incomplete current files', () => {
  it.each([{ version: 1 }, { version: 1, data: {} }, { version: 1, data: null }])(
    'reads an empty rows map when current registry data lacks rows (%j)',
    (file) => {
      const root = useOwnWorkspaceRoot('missing-rows');
      writeFileSync(join(root, 'git-status.json'), JSON.stringify(file));
      const worktree = join(root, 'project');

      expect(gitStatusRowFor(worktree)).toBeUndefined();
      expect(listGitStatusRows()).toEqual({});
      expect(() => forgetGitStatusRow(worktree)).not.toThrow();
    },
  );
});
