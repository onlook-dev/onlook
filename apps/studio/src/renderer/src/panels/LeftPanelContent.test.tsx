import { afterEach, describe, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { WorkspaceCreated } from '@studio/events';
import { t } from '@studio/i18n';
import { LeftPanelContent } from './LeftPanelContent.js';
import { useWorkspaceStore } from '../workspace/store.js';
import { useProjectsStore } from '../projects/store.js';

const workspace: WorkspaceCreated = {
  workspacePath: '/fixture/project', workspaceName: 'slate-wren', branchName: 'onlook/slate-wren',
  baseBranch: 'main', sourceRepoName: 'Project', sourcePath: '/fixture/source',
  sourceRepoRoot: '/fixture/source', repoIdentity: 'blank/fixture', copiedEnvFiles: [], origin: 'blank',
};

afterEach(() => {
  useWorkspaceStore.getInitialState().workspace = null;
  useProjectsStore.getInitialState().workspaces = [];
});

describe('left panel content', () => {
  for (const view of ['designs', 'code'] as const) {
    it(`shows the untitled project name in the shared ${view} header`, () => {
      useWorkspaceStore.getInitialState().workspace = workspace;
      const markup = renderToStaticMarkup(<LeftPanelContent view={view}><div>Panel</div></LeftPanelContent>);
      expect(markup).toContain(t('tabs.untitledProject'));
      expect(markup).not.toContain(workspace.workspaceName);
    });
  }

  it('shows a name broadcast after a blank project is renamed', () => {
    useWorkspaceStore.getInitialState().workspace = workspace;
    useProjectsStore.getInitialState().workspaces = [{
      repoIdentity: workspace.repoIdentity, name: 'Project', sourcePath: workspace.sourcePath,
      lastOpenedAt: '', archived: false, projects: [{
        workspacePath: workspace.workspacePath, name: 'Garden', editableName: 'Garden', displayName: 'Garden', branchName: 'onlook/garden',
        repoIdentity: workspace.repoIdentity, lastOpenedAt: '', createdAt: '', missing: false, archived: false,
      }],
    }];
    const markup = renderToStaticMarkup(<LeftPanelContent view="designs"><div>Panel</div></LeftPanelContent>);
    expect(markup).toContain('Garden');
    expect(markup).not.toContain(t('tabs.untitledProject'));
  });

  it('keeps the name of an imported project', () => {
    useWorkspaceStore.getInitialState().workspace = { ...workspace, origin: 'imported' };
    const markup = renderToStaticMarkup(<LeftPanelContent view="designs"><div>Panel</div></LeftPanelContent>);
    expect(markup).toContain(workspace.workspaceName);
    expect(markup).not.toContain(t('tabs.untitledProject'));
  });

  it('keeps an explicit name that matches the generated branch name', () => {
    useWorkspaceStore.getInitialState().workspace = { ...workspace, displayName: workspace.workspaceName };
    const markup = renderToStaticMarkup(<LeftPanelContent view="designs"><div>Panel</div></LeftPanelContent>);
    expect(markup).toContain(workspace.workspaceName);
    expect(markup).not.toContain(t('tabs.untitledProject'));
  });

  it('shows the active view at once, with no fade that would drop the panel blur (ONL-2593)', () => {
    const markup = renderToStaticMarkup(<LeftPanelContent view="code"><div>Active code</div></LeftPanelContent>);
    expect(markup).toContain('Active code');
    expect(markup).not.toContain('inert');
    expect(markup).not.toContain('opacity:');
  });
});
