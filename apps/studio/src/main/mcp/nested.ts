import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { worktreePointer } from '../workspace/git.js';

export interface NestedRepository {
  folder: string;
  /** False for a submodule or a git folder kept elsewhere, which `open_folder` won't open as a Project. */
  opensAlone: boolean;
}

function repositoryAt(folder: string): NestedRepository | undefined {
  const pointer = worktreePointer(folder);
  if (pointer !== undefined) return { folder, opensAlone: existsSync(join(pointer, 'commondir')) || !existsSync(pointer) };
  return ['HEAD', 'objects', 'refs'].every((name) => existsSync(join(folder, '.git', name))) ? { folder, opensAlone: true } : undefined;
}

/** The repository or worktree `path` belongs to when it starts below `root`. Both paths are canonical. */
export function nestedRepository(path: string, root: string): NestedRepository | undefined {
  let nearest: NestedRepository | undefined;
  for (let folder = path; folder.length > root.length; folder = dirname(folder)) {
    const found = repositoryAt(folder);
    if (found?.opensAlone === true) return found;
    nearest ??= found;
  }
  return nearest;
}
