import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import * as fs from 'node:fs';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { appServerToolNames, appServerToolRunner, appServerToolSpecs, APPSERVER_APPROVAL_TOOLS, inertToolSinks } from './appserver/tools.js';
import { deleteProjectFileTool, deleteProjectFiles, validateDeleteProjectFiles } from './delete-project-file.js';
import { studioToolDefinitions, type StudioToolSinks } from './studio-tools.js';
import { DELETE_PROJECT_FILE_TOOL, DELETE_PROJECT_FILE_TOOL_NAME, STUDIO_AUTO_APPROVED_TOOLS } from './tool-names.js';

let fixture: string;
let worktree: string;
let outside: string;

beforeEach(() => {
  const scratch = resolve('.scratch/tmp');
  mkdirSync(scratch, { recursive: true });
  fixture = mkdtempSync(join(scratch, 'delete-project-file-'));
  worktree = join(fixture, 'project');
  outside = join(fixture, 'outside');
  mkdirSync(join(worktree, 'src'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(worktree, 'src/old.ts'), 'old project file');
  writeFileSync(join(worktree, '.git'), 'gitdir: /somewhere/else');
  writeFileSync(join(outside, 'secret.ts'), 'outside project');
});

afterEach(() => rmSync(fixture, { recursive: true, force: true }));

describe('confined project file deletion', () => {
  it('removes empty option folders after deleting their last files', () => {
    const paths = ['options/first/index.html', 'options/second/index.html', 'options/third/index.html'];
    for (const path of paths) {
      mkdirSync(dirname(join(worktree, path)), { recursive: true });
      writeFileSync(join(worktree, path), '<main>Option</main>');
    }
    writeFileSync(join(worktree, 'index.html'), '<main>Chosen option</main>');

    expect(deleteProjectFiles(worktree, paths)).toEqual({ ok: true, deleted: paths, notDeleted: [] });
    expect(existsSync(join(worktree, 'options'))).toBe(false);
    expect(readFileSync(join(worktree, 'index.html'), 'utf8')).toBe('<main>Chosen option</main>');
  });

  it('keeps nonempty ancestors, hidden files and unrelated empty folders', () => {
    mkdirSync(join(worktree, 'src/option'));
    mkdirSync(join(worktree, 'src/unused'));
    writeFileSync(join(worktree, 'src/option/index.html'), 'option');
    writeFileSync(join(worktree, 'src/.keep'), '');

    expect(deleteProjectFiles(worktree, ['src/option/index.html', 'src/old.ts']).ok).toBe(true);
    expect(existsSync(join(worktree, 'src/option'))).toBe(false);
    expect(lstatSync(join(worktree, 'src/unused')).isDirectory()).toBe(true);
    expect(readFileSync(join(worktree, 'src/.keep'), 'utf8')).toBe('');
  });

  it('never removes the project root even when the last file is deleted', () => {
    fs.unlinkSync(join(worktree, '.git'));
    expect(deleteProjectFiles(worktree, ['src/old.ts']).ok).toBe(true);
    expect(existsSync(join(worktree, 'src'))).toBe(false);
    expect(lstatSync(worktree).isDirectory()).toBe(true);
    writeFileSync(join(worktree, 'index.html'), 'page');
    const removals = spyOn(fs, 'rmdirSync');
    try {
      expect(deleteProjectFiles(worktree, ['index.html']).ok).toBe(true);
      expect(removals).not.toHaveBeenCalled();
    } finally {
      removals.mockRestore();
    }
    expect(lstatSync(worktree).isDirectory()).toBe(true);
  });

  it('keeps cleaning up when an outside writer removes a folder first', () => {
    mkdirSync(join(worktree, 'options/first'), { recursive: true });
    writeFileSync(join(worktree, 'options/first/index.html'), 'option');
    const removeDirectory = fs.rmdirSync;
    const raced = spyOn(fs, 'rmdirSync').mockImplementation((path) => {
      removeDirectory(path);
      if (String(path).endsWith(join('options', 'first'))) throw Object.assign(new Error('No such file or directory'), { code: 'ENOENT' });
    });
    try {
      expect(deleteProjectFiles(worktree, ['options/first/index.html']).ok).toBe(true);
      expect(existsSync(join(worktree, 'options'))).toBe(false);
    } finally {
      raced.mockRestore();
    }
  });

  it('still reports deleted files when empty folder cleanup is denied', () => {
    const failure = spyOn(fs, 'rmdirSync').mockImplementation(() => {
      throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
    });
    try {
      expect(deleteProjectFiles(worktree, ['src/old.ts'])).toEqual({ ok: true, deleted: ['src/old.ts'], notDeleted: [] });
      expect(existsSync(join(worktree, 'src/old.ts'))).toBe(false);
      expect(lstatSync(join(worktree, 'src')).isDirectory()).toBe(true);
    } finally {
      failure.mockRestore();
    }
  });

  it('deletes a validated batch and reports every path', () => {
    writeFileSync(join(worktree, 'src/other.ts'), 'other');
    expect(deleteProjectFiles(worktree, ['src/old.ts', 'src/other.ts'])).toEqual({
      ok: true, deleted: ['src/old.ts', 'src/other.ts'], notDeleted: [],
    });
    expect(existsSync(join(worktree, 'src/old.ts'))).toBe(false);
    expect(existsSync(join(worktree, 'src/other.ts'))).toBe(false);
  });

  it('refuses the whole batch before mutation when any path is invalid', () => {
    expect(deleteProjectFiles(worktree, ['src/old.ts', '../outside/secret.ts'])).toMatchObject({
      ok: false, deleted: [], notDeleted: [{ path: 'src/old.ts' }, { path: '../outside/secret.ts' }],
    });
    expect(existsSync(join(worktree, 'src/old.ts'))).toBe(true);
    expect(existsSync(join(outside, 'secret.ts'))).toBe(true);
  });

  it('refuses empty, duplicate, ambiguous and oversized input before approval', () => {
    for (const input of [{ paths: [] }, { paths: ['src/old.ts', 'src/old.ts'] }, { path: 'src/old.ts', paths: ['src/old.ts'] }, { paths: Array.from({ length: 51 }, (_, index) => `src/${index}.ts`) }]) {
      expect(validateDeleteProjectFiles(worktree, input)).toMatchObject({ ok: false });
    }
  });

  it('validates every batch path with the single-file exclusions', () => {
    symlinkSync(join(worktree, 'src/old.ts'), join(worktree, 'linked.ts'));
    for (const path of ['src', '.', '.git', 'linked.ts', 'node_modules/file.ts', 'missing.ts', '../outside/secret.ts']) {
      expect(validateDeleteProjectFiles(worktree, { paths: ['src/old.ts', path] })).toMatchObject({ ok: false });
      expect(existsSync(join(worktree, 'src/old.ts'))).toBe(true);
    }
  });

  it('names a missing batch path without claiming it existed before', () => {
    expect(validateDeleteProjectFiles(worktree, { paths: ['src/old.ts', 'src/missing.ts'] })).toEqual({
      ok: false, reason: 'src/missing.ts: The file does not exist.',
    });
    expect(existsSync(join(worktree, 'src/old.ts'))).toBe(true);
  });

  it('accepts the maximum batch and refuses aliases of the same file', () => {
    const paths = Array.from({ length: 50 }, (_, index) => `src/file-${index}.ts`);
    for (const path of paths) writeFileSync(join(worktree, path), path);
    expect(validateDeleteProjectFiles(worktree, { paths })).toEqual({ ok: true, paths });
    expect(deleteProjectFiles(worktree, paths).deleted).toHaveLength(50);
    symlinkSync(join(worktree, 'src'), join(worktree, 'alias'));
    expect(validateDeleteProjectFiles(worktree, { paths: ['src/old.ts', 'alias/old.ts'] })).toMatchObject({ ok: false });
  });

  it('reports partial execution failures without hiding successful deletions', () => {
    for (const name of ['other.ts', 'last.ts']) writeFileSync(join(worktree, 'src', name), name);
    const unlink = fs.unlinkSync;
    const failure = spyOn(fs, 'unlinkSync').mockImplementation((path) => {
      if (path === join(worktree, 'src/other.ts')) throw Object.assign(new Error(`EACCES: ${path}`), { code: 'EACCES' });
      unlink(path);
    });
    try {
      expect(deleteProjectFiles(worktree, ['src/old.ts', 'src/other.ts', 'src/last.ts'])).toEqual({
        ok: false, deleted: ['src/old.ts', 'src/last.ts'], notDeleted: [{ path: 'src/other.ts', reason: 'Permission to delete the file was denied.' }],
      });
    } finally {
      failure.mockRestore();
    }
    expect(existsSync(join(worktree, 'src/old.ts'))).toBe(false);
    expect(existsSync(join(worktree, 'src/other.ts'))).toBe(true);
    expect(existsSync(join(worktree, 'src/last.ts'))).toBe(false);
  });

  it('unlinks a regular file and reports its relative path', () => {
    expect(deleteProjectFiles(worktree, ['src/old.ts'])).toEqual({ ok: true, deleted: ['src/old.ts'], notDeleted: [] });
    expect(existsSync(join(worktree, 'src/old.ts'))).toBe(false);
    expect(readFileSync(join(outside, 'secret.ts'), 'utf8')).toBe('outside project');
  });

  it('accepts an absolute in-project path through a canonical worktree alias', () => {
    const alias = join(fixture, 'project-alias');
    symlinkSync(worktree, alias);
    expect(deleteProjectFiles(alias, [join(worktree, 'src/old.ts')])).toEqual({ ok: true, deleted: ['src/old.ts'], notDeleted: [] });
    expect(existsSync(join(worktree, 'src/old.ts'))).toBe(false);
  });

  it('cleans the canonical parent without deleting an in-project directory alias', () => {
    symlinkSync(join(worktree, 'src'), join(worktree, 'inside'));
    expect(deleteProjectFiles(worktree, ['inside/old.ts'])).toEqual({ ok: true, deleted: ['src/old.ts'], notDeleted: [] });
    expect(lstatSync(join(worktree, 'inside')).isSymbolicLink()).toBe(true);
    expect(existsSync(join(worktree, 'src/old.ts'))).toBe(false);
    expect(existsSync(join(worktree, 'src'))).toBe(false);
  });

  it('refuses traversal, absolute outside paths, and escaped symlinks', () => {
    symlinkSync(outside, join(worktree, 'escape'));
    symlinkSync(join(outside, 'secret.ts'), join(worktree, 'escaped-file.ts'));
    for (const path of [relative(worktree, join(outside, 'secret.ts')), join(outside, 'secret.ts'), 'escape/secret.ts', 'escaped-file.ts', 'src/\0old.ts']) {
      expect(deleteProjectFiles(worktree, [path]).ok).toBe(false);
      expect(readFileSync(join(outside, 'secret.ts'), 'utf8')).toBe('outside project');
    }
  });

  it('refuses directories, the project root, and even an in-project leaf symlink', () => {
    symlinkSync(join(worktree, 'src/old.ts'), join(worktree, 'linked.ts'));
    for (const path of ['src', '.', 'linked.ts']) expect(deleteProjectFiles(worktree, [path]).ok).toBe(false);
    expect(lstatSync(join(worktree, 'src')).isDirectory()).toBe(true);
    expect(lstatSync(join(worktree, 'linked.ts')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(worktree, 'src/old.ts'), 'utf8')).toBe('old project file');
  });

  it('refuses the worktree git pointer and aliases to it', () => {
    symlinkSync(join(worktree, '.git'), join(worktree, 'gitlink'));
    for (const path of ['.git', 'src/../.git', 'gitlink']) expect(deleteProjectFiles(worktree, [path]).ok).toBe(false);
    expect(readFileSync(join(worktree, '.git'), 'utf8')).toBe('gitdir: /somewhere/else');
  });

  it('refuses Git directory contents, including symlink aliases', () => {
    const nested = join(worktree, 'nested');
    mkdirSync(join(nested, '.git'), { recursive: true });
    writeFileSync(join(nested, '.git/config'), 'keep');
    symlinkSync(join(nested, '.git'), join(worktree, 'gitdir'));
    for (const path of ['nested/.git/config', 'gitdir/config']) expect(deleteProjectFiles(worktree, [path]).ok).toBe(false);
    expect(readFileSync(join(nested, '.git/config'), 'utf8')).toBe('keep');
  });

  it('honors Stop before mutation', () => {
    const controller = new AbortController();
    controller.abort();
    expect(deleteProjectFiles(worktree, ['src/old.ts'], controller.signal)).toMatchObject({ ok: false, deleted: [], notDeleted: [{ path: 'src/old.ts', reason: 'The deletion was stopped.' }] });
    expect(readFileSync(join(worktree, 'src/old.ts'), 'utf8')).toBe('old project file');
  });
});

describe('the shared Studio tool lifecycle', () => {
  const configured = (): StudioToolSinks => ({
    ...inertToolSinks(),
    onDeleteProjectFile: (paths, signal) => deleteProjectFiles(worktree, paths, signal),
  });

  it('is absent from both SDK inventories without a project sink', () => {
    expect(studioToolDefinitions(inertToolSinks()).map((definition) => definition.name)).not.toContain(DELETE_PROJECT_FILE_TOOL_NAME);
    expect(appServerToolNames(inertToolSinks())).not.toContain(DELETE_PROJECT_FILE_TOOL_NAME);
  });

  it('offers both SDKs the same typed path, prompt, and destructive approval', () => {
    const claude = studioToolDefinitions(configured()).find((definition) => definition.name === DELETE_PROJECT_FILE_TOOL_NAME);
    const codex = appServerToolSpecs(configured()).find((definition) => definition.name === DELETE_PROJECT_FILE_TOOL_NAME);
    expect(claude).toMatchObject({
      name: DELETE_PROJECT_FILE_TOOL_NAME,
      annotations: { readOnlyHint: false, destructiveHint: true },
      _meta: { 'anthropic/alwaysLoad': true },
    });
    expect(codex?.description).toBe(claude?.description);
    expect(codex?.description).toContain('not Bash');
    expect(codex?.description).toContain('changed-files list');
    expect(codex?.description).toContain('A folder the deletion leaves empty is removed with its last file');
    expect(codex?.inputSchema).toMatchObject({
      type: 'object', additionalProperties: false,
      properties: { path: { type: 'string' } },
    });
    expect(DELETE_PROJECT_FILE_TOOL).toBe('mcp__studio__delete_project_file');
    expect(STUDIO_AUTO_APPROVED_TOOLS).not.toContain(DELETE_PROJECT_FILE_TOOL);
    expect(APPSERVER_APPROVAL_TOOLS).toContain(DELETE_PROJECT_FILE_TOOL_NAME);
  });

  it('really deletes through each SDK runner', async () => {
    writeFileSync(join(worktree, 'src/codex.ts'), 'codex');
    const sinks = configured();
    const claude = deleteProjectFileTool(sinks.onDeleteProjectFile!);
    const result = await claude.handler({ path: 'src/old.ts', paths: undefined }, {});
    expect(result.isError).not.toBe(true);
    expect(existsSync(join(worktree, 'src/old.ts'))).toBe(false);
    expect(await appServerToolRunner(sinks)(DELETE_PROJECT_FILE_TOOL_NAME, { path: 'src/codex.ts' })).toMatchObject({ success: true });
    expect(existsSync(join(worktree, 'src/codex.ts'))).toBe(false);
    expect(existsSync(join(worktree, 'src'))).toBe(false);
  });

  it('accepts a list through both SDK runners and refuses an invalid batch without deleting its valid member', async () => {
    for (const name of ['first.ts', 'second.ts', 'third.ts', 'fourth.ts']) writeFileSync(join(worktree, 'src', name), name);
    const sinks = configured();
    const claude = deleteProjectFileTool(sinks.onDeleteProjectFile!);
    const codex = appServerToolRunner(sinks);
    expect((await claude.handler({ path: undefined, paths: ['src/first.ts', 'src/second.ts'] }, {})).isError).not.toBe(true);
    expect(await codex(DELETE_PROJECT_FILE_TOOL_NAME, { paths: ['src/third.ts', 'src/fourth.ts'] })).toMatchObject({ success: true });
    expect(await codex(DELETE_PROJECT_FILE_TOOL_NAME, { paths: ['src/old.ts', 'missing.ts'] })).toMatchObject({ success: false });
    expect(existsSync(join(worktree, 'src/old.ts'))).toBe(true);
    for (const name of ['first.ts', 'second.ts', 'third.ts', 'fourth.ts']) expect(existsSync(join(worktree, 'src', name))).toBe(false);
  });

  it('returns isError for refusals, missing files, and malformed paths on both SDKs', async () => {
    const sinks = configured();
    const claude = deleteProjectFileTool(sinks.onDeleteProjectFile!);
    for (const path of ['src', '.git', 'missing.ts', '../outside/secret.ts', '', 42, undefined]) {
      const args = { path };
      expect(await claude.handler(args as never, {})).toMatchObject({ isError: true });
      expect(await appServerToolRunner(sinks)(DELETE_PROJECT_FILE_TOOL_NAME, args)).toMatchObject({ success: false });
    }
    expect(existsSync(join(worktree, 'src/old.ts'))).toBe(true);
    expect(existsSync(join(outside, 'secret.ts'))).toBe(true);
  });

  it('returns isError when the sink throws or rejects', async () => {
    for (const onDeleteProjectFile of [() => { throw new Error('permission denied'); }, async () => { throw new Error('permission denied'); }]) {
      expect(await deleteProjectFileTool(onDeleteProjectFile).handler({ path: 'src/old.ts', paths: undefined }, {})).toMatchObject({ isError: true });
      expect(await appServerToolRunner({ ...configured(), onDeleteProjectFile })(DELETE_PROJECT_FILE_TOOL_NAME, { path: 'src/old.ts' })).toMatchObject({ success: false });
    }
    expect(existsSync(join(worktree, 'src/old.ts'))).toBe(true);
  });

  it('forwards the SDK AbortSignal and refuses a stopped call before reaching the sink', async () => {
    const controller = new AbortController();
    const signals: (AbortSignal | undefined)[] = [];
    const definition = deleteProjectFileTool((path, signal) => {
      signals.push(signal);
      return deleteProjectFiles(worktree, path, signal);
    });
    expect((await definition.handler({ path: 'src', paths: undefined }, { signal: controller.signal })).isError).toBe(true);
    expect(signals).toEqual([controller.signal]);
    controller.abort();
    expect(await definition.handler({ path: 'src/old.ts', paths: undefined }, { signal: controller.signal })).toMatchObject({ isError: true });
    expect(signals).toHaveLength(1);
    expect(existsSync(join(worktree, 'src/old.ts'))).toBe(true);
  });
});
