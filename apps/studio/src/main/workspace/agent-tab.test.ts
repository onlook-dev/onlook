import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { afterAll, expect, it } from 'bun:test';
import { cleanupTempFixtures, makeStateRoot, makeWorkspaceRoot, restoreWorkspaceRoot } from '@studio/fixtures';
import { createProjectTabByAgent } from './agent-tab.js';
import { rememberProject, resetWorkspaceCache } from './store.js';

afterAll(() => {
  restoreWorkspaceRoot();
  cleanupTempFixtures();
});

it('refuses a second Project from a folder shown in place, in words, and plans nothing (ONL-3462)', async () => {
  const root = makeWorkspaceRoot({ name: 'agent-tab-in-place' });
  process.env['STUDIO_STATE_ROOT'] = makeStateRoot({ name: 'agent-tab-in-place' });
  resetWorkspaceCache();
  const folder = join(root, 'site');
  mkdirSync(folder, { recursive: true });
  rememberProject({
    workspacePath: folder,
    workspaceName: 'site',
    branchName: 'main',
    baseBranch: 'main',
    sourceRepoName: 'site',
    sourcePath: folder,
    sourceRepoRoot: folder,
    repoIdentity: 'fixture/site',
    copiedEnvFiles: [],
    placement: 'in-place',
  });
  let planned = 0;
  const outcome = await createProjectTabByAgent(folder, () => {
    planned += 1;
    return Promise.reject(new Error('planned'));
  });
  expect(outcome).toMatchObject({ ok: false, reason: expect.stringContaining('shown in place') });
  expect(planned).toBe(0);
});
