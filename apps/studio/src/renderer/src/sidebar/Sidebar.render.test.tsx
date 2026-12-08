import { afterEach, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { WorkspaceCreated, WorkspaceSummary } from '@studio/events';
import { t } from '@studio/i18n';
import { Sidebar } from './Sidebar.js';
import { useWorkspaceStore } from '../workspace/store.js';
import { useProjectsStore } from '../projects/store.js';

afterEach(() => {
  useWorkspaceStore.getInitialState().workspace = null;
  useProjectsStore.getInitialState().workspaces = [];
});

it('shows the renamed branch before reopening and keeps it after reopening', () => {
  const workspace: WorkspaceCreated = {
    workspacePath: '/fixture/project',
    workspaceName: 'starter',
    branchName: 'fixture/starter',
    baseBranch: 'main',
    sourceRepoName: 'Project',
    sourcePath: '/fixture/source',
    sourceRepoRoot: '/fixture/source',
    repoIdentity: 'fixture',
    copiedEnvFiles: [],
    origin: 'blank',
  };
  const summary: WorkspaceSummary = {
    repoIdentity: 'fixture',
    name: 'Project',
    sourcePath: '/fixture/source',
    lastOpenedAt: '',
    archived: false,
    projects: [{
      workspacePath: workspace.workspacePath,
      name: 'Garden',
      editableName: 'Garden',
      displayName: 'Garden',
      branchName: 'fixture/garden',
      repoIdentity: 'fixture',
      lastOpenedAt: '',
      createdAt: '',
      missing: false,
      archived: false,
    }],
  };
  useWorkspaceStore.getInitialState().workspace = workspace;
  expect(renderToStaticMarkup(<Sidebar />)).toContain('fixture/starter');

  useProjectsStore.getInitialState().workspaces = [summary];
  const renamed = renderToStaticMarkup(<Sidebar />);
  expect(renamed).toContain('Garden');
  expect(renamed).toContain('fixture/garden');
  expect(renamed).not.toContain('fixture/starter');

  useWorkspaceStore.getInitialState().workspace = null;
  expect(renderToStaticMarkup(<Sidebar />)).not.toContain('fixture/garden');
  useWorkspaceStore.getInitialState().workspace = { ...workspace, displayName: 'Garden', branchName: 'fixture/garden' };
  expect(renderToStaticMarkup(<Sidebar />)).toBe(renamed);

  useWorkspaceStore.getInitialState().workspace = { ...workspace, workspacePath: '/fixture/other' };
  const other = renderToStaticMarkup(<Sidebar />);
  expect(other).toContain('fixture/starter');
  expect(other).not.toContain('fixture/garden');
});

it('renders a restored blank project without a saved branch name', () => {
  const workspace: WorkspaceCreated = {
    workspacePath: '/fixture/project',
    workspaceName: 'teal-skylark',
    branchName: 'fixture/teal-skylark',
    baseBranch: 'main',
    sourceRepoName: 'Project',
    sourcePath: '/fixture/source',
    sourceRepoRoot: '/fixture/source',
    repoIdentity: 'blank/fixture',
    copiedEnvFiles: [],
    origin: 'blank',
  };
  delete (workspace as Partial<WorkspaceCreated>).branchName;
  useWorkspaceStore.getInitialState().workspace = workspace;
  const markup = renderToStaticMarkup(<Sidebar />);
  expect(markup).toContain(t('sidebar.projectTitle.untitled'));
  expect(markup).toContain('sidebar-project-title');
  expect(markup).not.toContain('data-testid="sidebar-project-branch"');
  workspace.branchName = 'fixture/teal-skylark';
  const withBranch = renderToStaticMarkup(<Sidebar />);
  expect(withBranch).toContain(t('sidebar.projectTitle.untitled'));
  expect(withBranch).toContain('fixture/teal-skylark');
  workspace.history = 'none';
  const withoutHistory = renderToStaticMarkup(<Sidebar />);
  expect(withoutHistory).not.toContain('data-testid="sidebar-project-branch"');
  expect(withoutHistory).not.toContain('fixture/teal-skylark');
  workspace.displayName = 'Landing Page';
  delete (workspace as Partial<WorkspaceCreated>).branchName;
  expect(renderToStaticMarkup(<Sidebar />)).toContain('Landing Page');
});
