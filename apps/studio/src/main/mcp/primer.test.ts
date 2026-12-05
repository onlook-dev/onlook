import { expect, it } from 'bun:test';
import type { ClientKind } from './clients.js';
import { primerFor } from './primer.js';

const KINDS: readonly ClientKind[] = ['claude-code', 'codex', 'claude-desktop', 'claude-desktop-folder', 'gemini', 'other'];

it('every kind of client gets a primer that fits in the instructions it keeps', () => {
  for (const kind of KINDS) expect({ kind, fits: primerFor(kind).length <= 4_096 }).toEqual({ kind, fits: true });
});

it("tells Claude Desktop in a chat to build through Onlook, and in a folder to write with its own tools", () => {
  const chat = primerFor('claude-desktop');
  expect(chat).toContain('create_project');
  expect(chat).toContain("Onlook's file tools");
  const folder = primerFor('claude-desktop-folder');
  expect(folder).toContain('your own tools');
  expect(folder).toContain('only in Projects Onlook made');
  expect(folder).not.toContain('Linux VM');
});
