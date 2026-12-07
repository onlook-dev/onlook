import { expect, test } from 'bun:test';
import { makeDirWithFiles } from '@studio/fixtures';
import { windowsShellPermissions } from './shell-permissions.js';

test('Windows mirrors user Bash ask and deny rules but never copies allow rules', () => {
  const dir = makeDirWithFiles({ name: 'shell-permissions', files: {
    'settings.json': JSON.stringify({ permissions: { ask: ['Bash(git push:*)', 'Read(./notes)'], deny: ['Bash(rm:*)'], allow: ['Bash'] } }),
  } });
  expect(windowsShellPermissions({ CLAUDE_CONFIG_DIR: dir }, 'win32')).toEqual({
    ask: ['Bash(git push:*)', 'PowerShell(git push:*)'], deny: ['Bash(rm:*)', 'PowerShell(rm:*)'],
  });
  expect(windowsShellPermissions({ CLAUDE_CONFIG_DIR: dir }, 'darwin')).toEqual({ ask: [], deny: [] });
});

test('Windows asks for both shells when user permission rules cannot be read', () => {
  for (const content of ['{', '{"permissions":{"deny":[42]}}']) {
    const dir = makeDirWithFiles({ name: 'unreadable-shell-permissions', files: { 'settings.json': content } });
    expect(windowsShellPermissions({ CLAUDE_CONFIG_DIR: dir }, 'win32')).toEqual({ ask: ['Bash', 'PowerShell'], deny: [] });
  }
  const dir = makeDirWithFiles({ name: 'no-shell-permissions' });
  expect(windowsShellPermissions({ CLAUDE_CONFIG_DIR: dir }, 'win32')).toEqual({ ask: [], deny: [] });
});
