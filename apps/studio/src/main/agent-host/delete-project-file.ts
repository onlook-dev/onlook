import { lstatSync, rmdirSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { deleteProjectFilePaths, MAX_DELETE_PATHS, type DeleteProjectFilesOutcome } from '@studio/events';
import { canonicalPath } from '../lib/canonical-path.js';
import { resolveInWorktree, worktreeRelative } from '../code/scope.js';
import { DELETE_PROJECT_FILE_TOOL_NAME } from './tool-names.js';

export type DeleteProjectFileReport = (
  paths: string[],
  signal?: AbortSignal,
) => DeleteProjectFilesOutcome | Promise<DeleteProjectFilesOutcome>;

const pathSchema = z.string().min(1).max(4096);
const schema = {
  path: pathSchema.optional().describe('One existing project file, relative to the project root. Use either path or paths.'),
  paths: z.array(pathSchema).min(1).max(MAX_DELETE_PATHS, `Delete at most ${MAX_DELETE_PATHS} files per call. Split larger batches into separate calls.`).optional().describe(`All files to remove for this choice, in one call. Maximum ${MAX_DELETE_PATHS} paths. Use either path or paths.`),
};

export function validateDeleteProjectFiles(worktree: string, input: unknown): { ok: true; paths: string[] } | { ok: false; reason: string } {
  try {
    const parsed = deleteProjectFilePaths(input);
    if (!parsed.ok) return parsed;
    const paths: string[] = [];
    const resolved = new Set<string>();
    for (const path of parsed.paths) {
      let checked: ReturnType<typeof projectFileToDelete>;
      try {
        checked = projectFileToDelete(worktree, path);
      } catch (error) {
        return { ok: false, reason: `${path}: ${deleteFailureReason(error)}` };
      }
      if (!checked.ok) return { ok: false, reason: `${path}: ${checked.reason}` };
      if (resolved.has(checked.path)) return { ok: false, reason: `${path}: Each file must appear only once, including aliases.` };
      resolved.add(checked.path);
      paths.push(worktreeRelative(worktree, checked.path));
    }
    return { ok: true, paths };
  } catch (error) {
    return { ok: false, reason: deleteFailureReason(error) };
  }
}

function projectFileToDelete(worktree: string, path: string): { ok: true; path: string } | { ok: false; reason: string } {
  const scope = resolveInWorktree(worktree, path);
  if (!scope.ok) return { ok: false, reason: 'The path is outside the allowed project files.' };
  const requested = resolve(canonicalPath(worktree), path);
  if (relative(canonicalPath(worktree), requested).split(sep).includes('.git')) return { ok: false, reason: 'Git metadata cannot be deleted.' };
  if (!lstatSync(requested).isFile() || !lstatSync(scope.path).isFile()) return { ok: false, reason: 'Only an existing regular project file can be deleted.' };
  return { ok: true, path: scope.path };
}

function deleteFailureReason(error: unknown): string {
  const code = (error as { code?: string } | null)?.code;
  if (code === 'ENOENT') return 'The file does not exist.';
  if (code === 'EACCES' || code === 'EPERM') return 'Permission to delete the file was denied.';
  return 'The file could not be deleted.';
}

/** Every removal is rebuilt under the root, so a parent whose spelling the root does not share cannot carry the walk past it (ONL-3568). */
function removeEmptyParents(root: string, file: string): void {
  const inside = relative(root, dirname(file));
  if (inside === '' || isAbsolute(inside)) return;
  const segments = inside.split(sep);
  if (segments.includes('..')) return;
  for (let depth = segments.length; depth > 0; depth -= 1) {
    try {
      rmdirSync(join(root, ...segments.slice(0, depth)));
    } catch (error) {
      // A folder an outside writer removed first still leaves its parent to clean up.
      if ((error as { code?: string } | null)?.code !== 'ENOENT') return;
    }
  }
}

export function deleteProjectFiles(worktree: string, paths: string[], signal?: AbortSignal): DeleteProjectFilesOutcome {
  const checked = validateDeleteProjectFiles(worktree, { paths });
  if (!checked.ok) {
    const notDeleted = paths.map((path) => {
      try {
        const file = projectFileToDelete(worktree, path);
        return { path, reason: file.ok ? 'No files were deleted because the call could not be validated.' : file.reason };
      } catch (error) {
        return { path, reason: deleteFailureReason(error) };
      }
    });
    return { ok: false, deleted: [], notDeleted };
  }
  const deleted: string[] = [];
  const notDeleted: DeleteProjectFilesOutcome['notDeleted'] = [];
  if (signal?.aborted) return { ok: false, deleted, notDeleted: checked.paths.map((path) => ({ path, reason: 'The deletion was stopped.' })) };
  const root = canonicalPath(worktree);
  for (const path of checked.paths) {
    try {
      const result = projectFileToDelete(worktree, path);
      if (!result.ok) notDeleted.push({ path, reason: result.reason });
      else {
        unlinkSync(result.path);
        deleted.push(path);
        removeEmptyParents(root, result.path);
      }
    } catch (error) {
      notDeleted.push({ path, reason: deleteFailureReason(error) });
    }
  }
  return { ok: notDeleted.length === 0, deleted, notDeleted };
}

export function deleteProjectFileTool(onDeleteProjectFile: DeleteProjectFileReport) {
  return tool(
    DELETE_PROJECT_FILE_TOOL_NAME,
    'Delete existing regular project files. Pass all files for one choice in paths for one approval listing every file, ' +
      `up to ${MAX_DELETE_PATHS} files. Split larger batches into separate calls. For a single file, path is also accepted. ` +
      'A multi-file call needs explicit approval of that list and no approval is remembered, including for files you created. ' +
      'Use delete_project_file for every project file removal, ' +
      'not Bash, rm, or another shell command, so Onlook can report the deletion in the changed-files list. ' +
      'Directories, Git metadata, and paths outside the project are refused. ' +
      'A folder the deletion leaves empty is removed with its last file, so recreate it before writing there again. ' +
      'Normal destructive permission approval applies.',
    schema,
    async (args, extra) => {
      try {
        const paths = deleteProjectFilePaths(args);
        if (!paths.ok) throw new Error(paths.reason);
        const signal = (extra as { signal?: AbortSignal } | undefined)?.signal;
        signal?.throwIfAborted();
        const result = await onDeleteProjectFile(paths.paths, signal);
        return {
          ...(!result.ok ? { isError: true } : {}),
          content: [{ type: 'text' as const, text: JSON.stringify(result) }],
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: 'text' as const, text: `Onlook could not delete the project file: ${error instanceof Error ? error.message : String(error)}` }],
        };
      }
    },
    {
      alwaysLoad: true,
      annotations: { title: 'Delete a project file', readOnlyHint: false, destructiveHint: true },
    },
  );
}
