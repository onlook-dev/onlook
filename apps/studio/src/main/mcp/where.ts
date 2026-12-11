import { workspaceDisplayName, type HeldOrigin, type ProjectPlacement, type WorkspaceOrigin } from '@studio/events';
import { canonicalPath } from '../lib/canonical-path.js';
import { isContainedIn } from '../server/owner.js';
import { knownProject, listWorkspaces, workspaceHeldOrigin, workspaceProcessRoot } from '../workspace/store.js';
import type { Via } from './clients.js';

export type ProjectKind = 'in-place' | 'copy' | 'worktree' | 'made-in-onlook';

export interface ProjectPlace {
  project: string;
  name: string;
  branch: string;
  kind: ProjectKind;
  repoIdentity: string;
  /** The folder a copy or a worktree was made from; canonical. */
  source: string;
  openInTab: boolean;
}

export function projectKind(record: { placement?: ProjectPlacement; origin?: WorkspaceOrigin; heldOrigin?: HeldOrigin }, inProjectsFolder: boolean): ProjectKind {
  if (record.placement === 'in-place') return 'in-place';
  if (record.origin === 'blank' || (record.origin === 'duplicate' && record.heldOrigin === 'blank')) return 'made-in-onlook';
  return inProjectsFolder ? 'copy' : 'worktree';
}

export function placeOf(cwd: string, isOpen: (path: string) => boolean): ProjectPlace | undefined {
  const record = knownProject(cwd);
  if (record === undefined) return undefined;
  const project = canonicalPath(record.workspacePath);
  const heldOrigin = record.heldOrigin ?? workspaceHeldOrigin(record);
  return {
    project,
    name: workspaceDisplayName(record),
    branch: record.branchName,
    kind: projectKind({ ...record, ...(heldOrigin === undefined ? {} : { heldOrigin }) }, isContainedIn(project, canonicalPath(workspaceProcessRoot(record.workspacePath)))),
    repoIdentity: record.repoIdentity,
    source: canonicalPath(record.sourcePath),
    openInTab: isOpen(record.workspacePath),
  };
}

function everyPlace(isOpen: (path: string) => boolean): ProjectPlace[] {
  return listWorkspaces().flatMap((workspace) => workspace.projects.filter((project) => !project.missing).flatMap((project) => placeOf(project.workspacePath, isOpen) ?? []));
}

/** Projects holding the same repository as `folder`, or copied from it. Paths are canonical. */
export function otherProjectsOf(folder: ProjectPlace, all: readonly ProjectPlace[]): ProjectPlace[] {
  return all.filter((place) => place.project !== folder.project && (place.repoIdentity === folder.repoIdentity || place.source === folder.project));
}

function describe(place: ProjectPlace): string {
  const open = place.openInTab ? ', open in a tab' : '';
  if (place.kind === 'in-place') return `- ${place.name}: ${place.project}, a folder shown in place, on branch ${place.branch}${open}`;
  if (place.kind === 'made-in-onlook') return `- ${place.name}: ${place.project}, made in Onlook's projects folder${open}`;
  if (place.kind === 'worktree') return `- ${place.name}: ${place.project}, a git worktree of ${place.source} outside Onlook's projects folder, on branch ${place.branch}${open}`;
  return `- ${place.name}: ${place.project}, Onlook's copy of ${place.source}, on branch ${place.branch}${open}`;
}

export function othersParagraph(folder: string, others: readonly ProjectPlace[]): string | undefined {
  if (others.length === 0) return undefined;
  return [
    'Onlook also holds this repository as other Projects, each with its files in a folder of its own:',
    ...others.map(describe),
    `If the person means one of those, its files are in that folder, not in ${folder}: you can work there by its full path, or they can start you again in that folder.`,
  ].join('\n');
}

/** Names the person's other checkouts, so a relayed agent never gets it. */
export function elsewhere(cwd: string, via: Via, isOpen: (path: string) => boolean): string | undefined {
  if (via !== 'local') return undefined;
  const place = placeOf(cwd, isOpen);
  return place === undefined ? undefined : othersParagraph(place.project, otherProjectsOf(place, everyPlace(isOpen)));
}

/** Names the folder a copy came from, so a relayed agent never gets it. */
export function filesLine(cwd: string, via: Via, isOpen: (path: string) => boolean): string | undefined {
  if (via !== 'local') return undefined;
  const place = placeOf(cwd, isOpen);
  if (place === undefined) return undefined;
  const where =
    place.kind === 'copy'
      ? `Its files are in ${place.project}: Onlook's copy of ${place.source}, on branch ${place.branch}.`
      : place.kind === 'worktree'
        ? `Its files are in ${place.project}: a git worktree of ${place.source} outside Onlook's projects folder, on branch ${place.branch}.`
        : place.kind === 'in-place'
          ? `Its files are in ${place.project}, shown in place.`
          : `Its files are in ${place.project}, a folder Onlook made in its projects folder.`;
  return `${where} If you started in another folder, you can work there by its full path, or the person can start you again in that folder.`;
}
