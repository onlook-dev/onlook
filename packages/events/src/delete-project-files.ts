import { isRecord } from './guards.js';

export const MAX_DELETE_PATHS = 50;

export type DeleteProjectFilesOutcome = {
  ok: boolean;
  deleted: string[];
  notDeleted: { path: string; reason: string }[];
};

export function deleteProjectFilePaths(input: unknown): { ok: true; paths: string[] } | { ok: false; paths?: never; reason: string } {
  const record = isRecord(input) ? input : {};
  const fields = isRecord(record.arguments) ? record.arguments : isRecord(record.args) ? record.args : record;
  if (Object.keys(fields).some((key) => key !== 'path' && key !== 'paths') || (fields.path === undefined) === (fields.paths === undefined)) {
    return { ok: false, reason: 'Provide either path or paths, not both.' };
  }
  const paths: unknown = fields.paths ?? [fields.path];
  if (!Array.isArray(paths) || paths.length === 0 || paths.some((path) => typeof path !== 'string' || path.length === 0 || path.length > 4096 || path.includes('\0'))) {
    return { ok: false, reason: 'Provide a nonempty list of file paths.' };
  }
  if (paths.length > MAX_DELETE_PATHS) return { ok: false, reason: `Delete at most ${MAX_DELETE_PATHS} files per call. Split larger batches into separate calls.` };
  if (new Set(paths).size !== paths.length) return { ok: false, reason: 'Each file path must appear only once.' };
  return { ok: true, paths: [...paths] as string[] };
}

export function deleteProjectFilesOutcome(result: string | undefined): DeleteProjectFilesOutcome | undefined {
  if (result === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(result);
    if (!isRecord(value) || typeof value.ok !== 'boolean' || !Array.isArray(value.deleted) || !Array.isArray(value.notDeleted)) return undefined;
    if (!value.deleted.every((path) => typeof path === 'string') || !value.notDeleted.every((entry) => isRecord(entry) && typeof entry.path === 'string' && typeof entry.reason === 'string')) return undefined;
    return value as DeleteProjectFilesOutcome;
  } catch {
    return undefined;
  }
}
