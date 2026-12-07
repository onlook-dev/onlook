import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'bun:test';
import { makeStateRoot, makeWorkspaceRoot } from '@studio/fixtures';
import type { WelcomeProject } from '@studio/events';
import { briefing } from '../../instructions/context.js';
import { setLocale } from '@studio/i18n';
import { rememberProject, resetWorkspaceCache } from '../workspace/store.js';
import { sessionBriefingContext } from './briefing-context.js';

const workspace: WelcomeProject = {
  sourceRepoName: 'react-project-v1',
  workspaceName: 'skylark',
  branchName: 'ldavinci/skylark',
  baseBranch: 'main',
};

it('gives both harnesses the connected publishing instructions only behind the GitHub flag', () => {
  const saved = process.env['STUDIO_FLAGS'];
  try {
    for (const harness of ['claude', 'codex'] as const) {
      process.env['STUDIO_FLAGS'] = 'github-import';
      const connected = briefing(workspace, sessionBriefingContext(harness));
      expect(connected).toContain('use only `github_project`');
      expect(connected).toContain('report its message and stop');
      process.env['STUDIO_FLAGS'] = '-github-import';
      expect(briefing(workspace, sessionBriefingContext(harness))).not.toContain('use only `github_project`');
    }
  } finally {
    if (saved === undefined) delete process.env['STUDIO_FLAGS'];
    else process.env['STUDIO_FLAGS'] = saved;
  }
});

describe('the interface language reaches the agent (ONL-3139)', () => {
  afterEach(() => setLocale(undefined));

  it('tells both harnesses the interface is in Japanese, and that a language the person set wins', () => {
    setLocale('ja');
    for (const harness of ['claude', 'codex'] as const) {
      const text = briefing(workspace, sessionBriefingContext(harness)) ?? '';
      expect(text).toContain("Onlook's interface is in Japanese");
      expect(text).toContain('it wins over this paragraph');
    }
  });

  it('sends English, pseudo and an unchosen language the same briefing, with no language paragraph', () => {
    const unchosen = briefing(workspace, sessionBriefingContext('claude'));
    for (const locale of ['en', 'pseudo'] as const) {
      setLocale(locale);
      expect(briefing(workspace, sessionBriefingContext('claude'))).toBe(unchosen);
    }
    expect(unchosen).not.toContain("Onlook's interface is in");
  });
});

describe("a Project shown in place reaches each harness's briefing (ONL-3462)", () => {
  const saved = { state: process.env['STUDIO_STATE_ROOT'], workspaces: process.env['STUDIO_WORKSPACE_ROOT'] };
  afterAll(() => {
    for (const [key, value] of [['STUDIO_STATE_ROOT', saved.state], ['STUDIO_WORKSPACE_ROOT', saved.workspaces]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetWorkspaceCache();
  });

  it("reads the record's placement from the registry for both harnesses, and none for a worktree Onlook made", () => {
    process.env['STUDIO_STATE_ROOT'] = makeStateRoot({ name: 'briefing-placement' });
    const root = makeWorkspaceRoot({ name: 'briefing-placement' });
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
        repoIdentity: `briefing-${name}`,
        copiedEnvFiles: [],
        ...(name === 'own' ? { placement: 'in-place' as const } : {}),
      });
      return workspacePath;
    }) as [string, string];

    for (const harness of ['claude', 'codex'] as const) {
      expect({ harness, own: briefing(workspace, sessionBriefingContext(harness, own))?.includes("the person's own folder") }).toEqual({ harness, own: true });
      expect({ harness, made: briefing(workspace, sessionBriefingContext(harness, made))?.includes("the person's own folder") }).toEqual({ harness, made: false });
    }
  });
});
