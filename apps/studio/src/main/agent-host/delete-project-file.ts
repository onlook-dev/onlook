import { lstatSync, unlinkSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { canonicalPath } from '../lib/canonical-path.js';
import { resolveInWorktree, worktreeRelative } from '../code/scope.js';
import { DELETE_PROJECT_FILE_TOOL_NAME } from './tool-names.js';

export type DeleteProjectFileOutcome =
  | { ok: true; path: string }
  | { ok: false; reason: string };

export type DeleteProjectFileReport = (
  path: string | string[],
  signal?: AbortSignal,
) => DeleteProjectFileOutcome | DeleteProjectFilesOutcome | Promise<DeleteProjectFileOutcome | DeleteProjectFilesOutcome>;

export interface DeleteProjectFilesOutcome {
  ok: boolean;
  deleted: string[];
  notDeleted: { path: string; reason: string }[];
}

const MAX_DELETE_PATHS = 50;
const pathSchema = z.string().min(1).max(4096);
const schema = {
  path: pathSchema.optional().describe('One existing project file, relative to the project root. Use either path or paths.'),
  paths: z.array(pathSchema).min(1).max(MAX_DELETE_PATHS, 'Delete at most 50 files per call. Split larger batches into separate calls.').optional().describe('All files to remove for this choice, in one call. Maximum 50 paths. Use either path or paths.'),
};

function deleteProjectFilePaths(input: unknown): string[] {
  const args = z.object(schema).strict().parse(input);
  if ((args.path === undefined) === (args.paths === undefined)) throw new Error('Provide either path or paths, not both. Split batches larger than 50 files into separate calls.');
  const paths = args.paths ?? [args.path!];
  if (new Set(paths).size !== paths.length) throw new Error('Each file path must appear only once.');
  return paths;
}

export function validateDeleteProjectFiles(worktree: string, input: unknown): { ok: true; paths: string[] } | { ok: false; reason: string } {
  try {
    const paths = deleteProjectFilePaths(input);
    const resolved = new Set<string>();
    for (const path of paths) {
      const checked = projectFileToDelete(worktree, path);
      if (!checked.ok) return { ok: false, reason: `${path}: ${checked.reason}` };
      if (resolved.has(checked.path)) return { ok: false, reason: `${path}: Each file must appear only once, including aliases.` };
      resolved.add(checked.path);
    }
    return { ok: true, paths: [...paths] };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

function projectFileToDelete(worktree: string, path: string): DeleteProjectFileOutcome {
  const scope = resolveInWorktree(worktree, path);
  if (!scope.ok) return { ok: false, reason: 'The path is outside the allowed project files.' };
  const requested = resolve(canonicalPath(worktree), path);
  if (relative(canonicalPath(worktree), requested).split(sep).includes('.git')) return { ok: false, reason: 'Git metadata cannot be deleted.' };
  if (!lstatSync(requested).isFile() || !lstatSync(scope.path).isFile()) return { ok: false, reason: 'Only an existing regular project file can be deleted.' };
  return { ok: true, path: scope.path };
}

export function deleteProjectFile(
  worktree: string,
  path: string,
  signal?: AbortSignal,
): DeleteProjectFileOutcome {
  signal?.throwIfAborted();
  const checked = projectFileToDelete(worktree, path);
  if (!checked.ok) return checked;
  signal?.throwIfAborted();
  unlinkSync(checked.path);
  return { ok: true, path: worktreeRelative(worktree, checked.path) };
}

export function deleteProjectFiles(worktree: string, paths: string[], signal?: AbortSignal, remove = deleteProjectFile): DeleteProjectFilesOutcome {
  const checked = validateDeleteProjectFiles(worktree, { paths });
  if (!checked.ok) return { ok: false, deleted: [], notDeleted: paths.map((path) => ({ path, reason: checked.reason })) };
  const deleted: string[] = [];
  const notDeleted: DeleteProjectFilesOutcome['notDeleted'] = [];
  for (const path of checked.paths) {
    try {
      const result = remove(worktree, path, signal);
      if (result.ok) deleted.push(path);
      else notDeleted.push({ path, reason: result.reason });
    } catch (error) {
      notDeleted.push({ path, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { ok: notDeleted.length === 0, deleted, notDeleted };
}

export function deleteProjectFileTool(onDeleteProjectFile: DeleteProjectFileReport) {
  return tool(
    DELETE_PROJECT_FILE_TOOL_NAME,
    'Delete existing regular project files. Pass all files for one choice in paths for one approval listing every file, ' +
      'up to 50 files. Split larger batches into separate calls. For a single file, path is also accepted. ' +
      'Each call needs explicit approval and no approval is remembered, including for files you created. ' +
      'Use delete_project_file for every project file removal, ' +
      'not Bash, rm, or another shell command, so Onlook can report the deletion in the changed-files list. ' +
      'Directories, Git metadata, and paths outside the project are refused. Normal destructive permission approval applies.',
    schema,
    async (args, extra) => {
      try {
        const paths = deleteProjectFilePaths(args);
        const signal = (extra as { signal?: AbortSignal } | undefined)?.signal;
        signal?.throwIfAborted();
        const result = await onDeleteProjectFile(args.paths === undefined ? paths[0]! : paths, signal);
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
