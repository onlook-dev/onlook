import { describe, expect, test } from 'bun:test';
import { deleteProjectFilePaths, deleteProjectFilesOutcome, MAX_DELETE_PATHS } from './delete-project-files.js';

describe('project deletion input', () => {
  test('uses one list for scalar, list and wrapped inputs without sharing mutable input', () => {
    const paths = ['src/only.ts'];
    for (const input of [{ path: paths[0] }, { paths }, { arguments: { paths } }, { args: { path: paths[0] } }]) {
      expect(deleteProjectFilePaths(input)).toEqual({ ok: true, paths });
    }
    const result = deleteProjectFilePaths({ paths });
    paths.push('src/later.ts');
    expect(result).toEqual({ ok: true, paths: ['src/only.ts'] });
  });

  test('rejects ambiguous, empty, duplicate, malformed and oversized calls', () => {
    for (const input of [null, {}, { paths: [] }, { path: '', paths: [] }, { paths: ['a', 'a'] }, { paths: [42] }, { paths: 'a' }, { path: 'a', extra: true }, { path: 'a\0b' }]) {
      expect(deleteProjectFilePaths(input).ok).toBe(false);
    }
    const paths = Array.from({ length: MAX_DELETE_PATHS + 1 }, (_, index) => `src/${index}.ts`);
    expect(deleteProjectFilePaths({ paths })).toMatchObject({ ok: false, reason: `Delete at most ${MAX_DELETE_PATHS} files per call. Split larger batches into separate calls.` });
  });

  test('reads only a structured per-file outcome', () => {
    const outcome = { ok: false, deleted: ['src/a.ts'], notDeleted: [{ path: 'src/b.ts', reason: 'Permission denied.' }] };
    expect(deleteProjectFilesOutcome(JSON.stringify(outcome))).toEqual(outcome);
    for (const result of [undefined, 'Denied', '{}', '{"ok":false,"deleted":[42],"notDeleted":[]}']) expect(deleteProjectFilesOutcome(result)).toBeUndefined();
  });
});
