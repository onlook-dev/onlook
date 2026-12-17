import { homedir } from 'node:os';
import { join } from 'node:path';
import { workspaceDisplayName, type HeldOrigin, type ProjectPlacement, type WorkspaceOrigin } from '@studio/events';
import { canonicalPath } from '../lib/canonical-path.js';
import { isContainedIn } from '../server/owner.js';
import { knownProject, listWorkspaces, workspaceHeldOrigin, workspaceProcessRoot } from '../workspace/store.js';
import type { ClientKind, Via } from './clients.js';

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

export const NO_BRANCH = 'not on a branch';

function branchWords(branch: string): string {
  return branch === '' ? NO_BRANCH : `on branch ${branch}`;
}

function describe(place: ProjectPlace): string {
  const open = place.openInTab ? ', open in a tab' : '';
  if (place.kind === 'in-place') return `- ${place.name}: ${place.project}, a folder shown in place, ${branchWords(place.branch)}${open}`;
  if (place.kind === 'made-in-onlook') return `- ${place.name}: ${place.project}, made in Onlook's projects folder${open}`;
  if (place.kind === 'worktree') return `- ${place.name}: ${place.project}, a git worktree of ${place.source} outside Onlook's projects folder, ${branchWords(place.branch)}${open}`;
  return `- ${place.name}: ${place.project}, Onlook's copy of ${place.source}, ${branchWords(place.branch)}${open}`;
}

export function insideLibrary(path: string): boolean {
  return isContainedIn(canonicalPath(path), canonicalPath(join(homedir(), 'Library')));
}

const CODE_TAB_LIBRARY = "The Claude desktop app's Code tab can't open a folder inside ~/Library, but Claude Code in a terminal or an editor can.";

export function othersParagraph(folder: string, others: readonly ProjectPlace[], kind?: ClientKind): string | undefined {
  if (others.length === 0) return undefined;
  const library = kind === 'claude-code' && others.some((place) => insideLibrary(place.project)) ? ` ${CODE_TAB_LIBRARY} Onlook's file tools reach those Projects from the Code tab too.` : '';
  return [
    'Onlook also holds this repository as other Projects, each with its files in a folder of its own:',
    ...others.map(describe),
    `If the person means one of those, its files are in that folder, not in ${folder}: you can work there by its full path, or they can start you again in that folder. Tell them the path first, since the prompt asking them to allow access may not show it.${library}`,
  ].join('\n');
}

/** Names the person's other checkouts, so a relayed agent never gets it. */
export function elsewhere(cwd: string, via: Via, isOpen: (path: string) => boolean, kind?: ClientKind): string | undefined {
  if (via !== 'local') return undefined;
  const place = placeOf(cwd, isOpen);
  return place === undefined ? undefined : othersParagraph(place.project, otherProjectsOf(place, everyPlace(isOpen)), kind);
}

/** Names the folder a copy came from, so a relayed agent never gets it. */
export function filesLine(cwd: string, via: Via, isOpen: (path: string) => boolean, kind?: ClientKind): string | undefined {
  if (via !== 'local') return undefined;
  const place = placeOf(cwd, isOpen);
  if (place === undefined) return undefined;
  const where =
    place.kind === 'copy'
      ? `Its files are in ${place.project}: Onlook's copy of ${place.source}, ${branchWords(place.branch)}.`
      : place.kind === 'worktree'
        ? `Its files are in ${place.project}: a git worktree of ${place.source} outside Onlook's projects folder, ${branchWords(place.branch)}.`
        : place.kind === 'in-place'
          ? `Its files are in ${place.project}, shown in place.`
          : `Its files are in ${place.project}, a folder Onlook made in its projects folder.`;
  const library = kind === 'claude-code' && insideLibrary(place.project) ? ` ${CODE_TAB_LIBRARY} Onlook's file tools reach this Project from the Code tab too.` : '';
  return `${where} If you started in another folder, you can work in ${place.project} by its full path, or the person can start you again in it. Tell them the path first, since the prompt asking them to allow access may not show it.${library}`;
}
