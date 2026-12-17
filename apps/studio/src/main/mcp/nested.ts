import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { worktreePointer } from '../workspace/git.js';

export interface NestedRepository {
  folder: string;
  /** False when `open_folder` won't open it as a Project: a listed submodule, or a `.git` file whose git folder is elsewhere or gone. */
  opensAlone: boolean;
}

function isFolder(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch {
    return false;
  }
}

function hasOwnGitFolder(folder: string): boolean {
  return ['HEAD', 'objects', 'refs'].every((name) => existsSync(join(folder, '.git', name)));
}

function submodulePaths(repository: string): string[] {
  let listed: string;
  try {
    listed = readFileSync(join(repository, '.gitmodules'), 'utf8');
  } catch {
    return [];
  }
  return [...listed.matchAll(/^\s*path\s*=\s*(.+?)\s*$/gm)].map((match) => match[1]!.replace(/^"(.*)"$/, '$1').replace(/\/+$/, ''));
}

function listedAsSubmodule(folder: string, root: string): boolean {
  for (let around = dirname(folder); around.length >= root.length; around = dirname(around)) {
    if (existsSync(join(around, '.git'))) return submodulePaths(around).includes(relative(around, folder).split(sep).join('/'));
    if (around === root) break;
  }
  return false;
}

function repositoryAt(folder: string, root: string): NestedRepository | undefined {
  if (!isFolder(folder)) return undefined;
  const pointer = worktreePointer(folder);
  if (pointer === undefined && !hasOwnGitFolder(folder)) return undefined;
  const own = pointer === undefined || existsSync(join(pointer, 'commondir'));
  return { folder, opensAlone: own && !listedAsSubmodule(folder, root) };
}

/** The repository or worktree `path` belongs to when it starts below `root`. Both paths are canonical. */
export function nestedRepository(path: string, root: string): NestedRepository | undefined {
  let nearest: NestedRepository | undefined;
  for (let folder = path; folder.length > root.length; folder = dirname(folder)) {
    const found = repositoryAt(folder, root);
    if (found?.opensAlone === true) return found;
    nearest ??= found;
  }
  return nearest;
}

export function opensAsItsOwnProject(folder: string, root: string): boolean {
  return repositoryAt(folder, root)?.opensAlone === true;
}

/** The innermost folder between `path` and `root` that `open_folder` opens as a Project of its own. Both paths are canonical. */
export function ownProjectHolding(path: string, root: string): string | undefined {
  for (let folder = path; folder.length > root.length; folder = dirname(folder)) {
    if (opensAsItsOwnProject(folder, root)) return folder;
  }
  return undefined;
}
