import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, expect, it } from 'bun:test';
import { makeStateRoot, makeWorkspaceRoot } from '@studio/fixtures';
import { rememberProject, resetWorkspaceCache } from '../workspace/store.js';
import { setupReopenDeps } from './index.js';
import { restartProjectOnOpen } from './setup-reopen.js';

const saved = { state: process.env['STUDIO_STATE_ROOT'], workspaces: process.env['STUDIO_WORKSPACE_ROOT'] };
afterAll(() => {
  for (const [key, value] of [['STUDIO_STATE_ROOT', saved.state], ['STUDIO_WORKSPACE_ROOT', saved.workspaces]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetWorkspaceCache();
});

it("reopening a Project shown in place never runs a saved setup, as reopening one Onlook made does (ONL-3462)", async () => {
  process.env['STUDIO_STATE_ROOT'] = makeStateRoot({ name: 'location-reopen' });
  const root = makeWorkspaceRoot({ name: 'location-reopen' });
  process.env['STUDIO_WORKSPACE_ROOT'] = root;
  resetWorkspaceCache();
  const [own, made] = ['own', 'made'].map((name) => {
    const workspacePath = join(root, name);
    mkdirSync(workspacePath, { recursive: true });
    rememberProject({
      workspacePath,
      workspaceName: name,
      branchName: 'main',
      baseBranch: 'main',
      sourceRepoName: name,
      sourcePath: workspacePath,
      sourceRepoRoot: workspacePath,
      repoIdentity: `reopen-${name}`,
      copiedEnvFiles: [],
      ...(name === 'own' ? { placement: 'in-place' as const } : {}),
    });
    return workspacePath;
  }) as [string, string];

  const ran: string[] = [];
  const outcome = (cwd: string) => restartProjectOnOpen(cwd, {
    ...setupReopenDeps,
    stillOpen: () => true,
    isStarterProject: () => false,
    setup: () => ({
      read: () => ({ saved: { revision: 'r', definition: { prepare: '', install: { script: 'true', inputs: [], outputs: [] }, servers: [] } }, verified: null, state: 'idle', failure: null }),
      run: async (path) => { ran.push(path); return { ok: true, snapshot: { saved: null, verified: null, state: 'idle', failure: null } }; },
    }),
  });

  expect(await outcome(own)).toBe('unknown');
  expect(await outcome(made)).toBe('saved');
  expect(ran).toEqual([made]);
});
