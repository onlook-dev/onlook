import { basename } from 'node:path';
import type { ProjectImportRefusalReason, ProjectImportTelemetryEntryPoint, WorkspaceCreated } from '@studio/events';
import { capture } from '../telemetry/index.js';
import { recoverWorktreeAt, type RecoveryOptions } from './discover.js';
import { readQuarantinedProjects } from './quarantine.js';
import { isCreationRunningFor } from './creation-probe.js';
import { repoIdentityFromRemoteUrl } from './naming.js';
import { isRemovingProject } from './remove-project.js';
import { nameUnnamedWorkspace, registeredProject, rememberProject, workspaceRoot } from './store.js';
import { recordProjectImported, type Capture } from './telemetry.js';
import { broadcastWorkspacesChanged } from './workspaces-changed.js';
import { checkWslTools } from '../env/wsl-tools.js';
import { wslProject } from '../env/wsl.js';

export type ProjectImportResult =
  | { ok: true; workspace: WorkspaceCreated }
  | { ok: false; reason: ProjectImportRefusalReason; detail?: string };

export interface ProjectImportDeps {
  capture: Capture;
  changed: () => void;
}

const defaultDeps: ProjectImportDeps = { capture, changed: broadcastWorkspacesChanged };

/** Classified here, never trusted from the caller: the discovered list goes stale, and the folder picker enters the same way (ONL-2522). */
export async function importWorktreeAt(
  workspacePath: string,
  entryPoint: ProjectImportTelemetryEntryPoint,
  deps: ProjectImportDeps = defaultDeps,
  options: RecoveryOptions = {},
): Promise<ProjectImportResult> {
  try {
    await checkWslTools(workspacePath, ['git', 'node']);
    return await importWorktreeInRuntime(workspacePath, entryPoint, deps, options);
  } catch (error) {
    if (wslProject(workspacePath) === undefined) throw error;
    recordProjectImported(entryPoint, { ok: false, refusal: 'runtime-unavailable' }, deps.capture);
    return { ok: false, reason: 'runtime-unavailable', detail: error instanceof Error ? error.message : String(error) };
  }
}

async function importWorktreeInRuntime(
  workspacePath: string,
  entryPoint: ProjectImportTelemetryEntryPoint,
  deps: ProjectImportDeps,
  options: RecoveryOptions,
): Promise<ProjectImportResult> {
  const outcome = await recoverWorktreeAt(workspacePath, readQuarantinedProjects(workspaceRoot()), options);
  if (!outcome.ok) {
    recordProjectImported(entryPoint, { ok: false, refusal: outcome.reason }, deps.capture);
    return { ok: false, reason: outcome.reason };
  }

  const { workspace, createdAt, lastOpenedAt, groupName, completedBy } = outcome.project;
  // Re-read: the classifier's gate opened before the branch and base ladder ran, and a second click fits inside that window (ONL-2522).
  if (registeredProject(workspace.workspacePath) !== undefined) {
    recordProjectImported(entryPoint, { ok: false, refusal: 'already-a-project' }, deps.capture);
    return { ok: false, reason: 'already-a-project' };
  }
  // The one registry write; a second door is a hole in the guard `main/agent-host` depends on.
  const remembered = rememberProject({
    ...workspace,
    ...(createdAt === undefined ? {} : { createdAt }),
    ...(lastOpenedAt === undefined ? {} : { lastOpenedAt }),
  }, 'insert');
  if (!remembered) {
    recordProjectImported(entryPoint, { ok: false, refusal: 'already-a-project' }, deps.capture);
    return { ok: false, reason: 'already-a-project' };
  }
  // Keyed off the identity the record is actually imported with, so the lookup cannot miss.
  if (groupName !== undefined) nameUnnamedWorkspace(workspace.repoIdentity, groupName);
  deps.changed();
  recordProjectImported(entryPoint, { ok: true, record: workspace, completedBy }, deps.capture);
  return { ok: true, workspace };
}

/** A folder with files and no repository, shown in place as it is: the record a git ladder would fill comes from the folder alone (ONL-3690). */
export function importFolderWithoutGit(
  folder: string,
  entryPoint: ProjectImportTelemetryEntryPoint,
  deps: ProjectImportDeps = defaultDeps,
): ProjectImportResult {
  const refused = (reason: ProjectImportRefusalReason): ProjectImportResult => {
    recordProjectImported(entryPoint, { ok: false, refusal: reason }, deps.capture);
    return { ok: false, reason };
  };
  if (registeredProject(folder) !== undefined) return refused('already-a-project');
  if (isCreationRunningFor(folder) || isRemovingProject(folder)) return refused('busy');
  const name = basename(folder);
  const workspace: WorkspaceCreated = {
    workspacePath: folder,
    workspaceName: name,
    branchName: '',
    baseBranch: '',
    sourceRepoName: name,
    sourcePath: folder,
    sourceRepoRoot: folder,
    repoIdentity: repoIdentityFromRemoteUrl(folder),
    placement: 'in-place',
    history: 'none',
    copiedEnvFiles: [],
  };
  if (!rememberProject(workspace, 'insert')) return refused('already-a-project');
  deps.changed();
  recordProjectImported(entryPoint, { ok: true, record: workspace, completedBy: 'git' }, deps.capture);
  return { ok: true, workspace };
}
