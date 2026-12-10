import { describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localToolDefinitions } from './workspace-tools.js';

function tool(root: string, name: string) {
  const found = localToolDefinitions(root).find((definition) => definition.name === name);
  if (found === undefined) throw new Error(`missing tool ${name}`);
  return found;
}

describe('the OpenAI workspace tools', () => {
  it('refuses to write through a symlink whose target does not exist yet', async () => {
    const root = mkdtempSync(join(tmpdir(), 'onlook-tools-'));
    const outside = mkdtempSync(join(tmpdir(), 'onlook-outside-'));
    const target = join(outside, 'pwned.txt');
    symlinkSync(target, join(root, 'escape'));

    await expect(tool(root, 'Write').run({ file_path: 'escape', content: 'WROTE OUTSIDE' }, new AbortController().signal))
      .rejects.toThrow(/symbolic link/);
    expect(existsSync(target)).toBe(false);
  });

  it('refuses a write under a symlinked folder even when the leaf is new', async () => {
    const root = mkdtempSync(join(tmpdir(), 'onlook-tools-'));
    const outside = mkdtempSync(join(tmpdir(), 'onlook-outside-'));
    symlinkSync(outside, join(root, 'linked'));

    await expect(tool(root, 'Write').run({ file_path: 'linked/new.txt', content: 'WROTE OUTSIDE' }, new AbortController().signal))
      .rejects.toThrow(/outside this project/);
    expect(existsSync(join(outside, 'new.txt'))).toBe(false);
  });

  it('still writes and edits inside the project', async () => {
    const root = mkdtempSync(join(tmpdir(), 'onlook-tools-'));
    const write = await tool(root, 'Write').run({ file_path: 'notes.txt', content: 'one' }, new AbortController().signal);
    expect(write.isError).toBeUndefined();
    const edit = await tool(root, 'Edit').run({ file_path: 'notes.txt', old_string: 'one', new_string: 'two' }, new AbortController().signal);
    expect(edit.isError).toBeUndefined();
    expect(readFileSync(join(root, 'notes.txt'), 'utf8')).toBe('two');
  });
});
