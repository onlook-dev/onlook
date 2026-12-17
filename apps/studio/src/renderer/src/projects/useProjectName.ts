import { workspaceDisplayName, type ProjectSummary } from '@studio/events';
import { t } from '@studio/i18n';
import { isBlankWorkspace, useWorkspaceStore } from '../workspace/store.js';
import { useProjectsStore } from './store.js';

/** Renames broadcast through the project list; the open workspace is a snapshot. */
function useListedProject(): ProjectSummary | undefined {
  const workspace = useWorkspaceStore((state) => state.workspace);
  return useProjectsStore((state) =>
    workspace === null ? undefined : state.workspaces
      .flatMap((entry) => entry.projects)
      .find((project) => project.workspacePath === workspace.workspacePath),
  );
}

export function useProjectName(): string | undefined {
  const workspace = useWorkspaceStore((state) => state.workspace);
  const listed = useListedProject();
  return listed?.editableName ?? (workspace ? workspaceDisplayName(workspace) : undefined);
}

export function useProjectBranchName(): string | undefined {
  const workspace = useWorkspaceStore((state) => state.workspace);
  const listed = useListedProject();
  return listed?.branchName ?? workspace?.branchName;
}

export function useProjectTitle(): string | undefined {
  const workspace = useWorkspaceStore((state) => state.workspace);
  const listed = useListedProject();
  const displayName = listed === undefined ? workspace?.displayName : listed.displayName;
  return isBlankWorkspace(workspace) && displayName === undefined
    ? t('sidebar.projectTitle.untitled')
    : listed?.editableName ?? (workspace ? workspaceDisplayName(workspace) : undefined);
}
