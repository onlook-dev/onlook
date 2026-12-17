import { expect, it } from 'bun:test';
import type { ClientKind } from './clients.js';
import { guideText, primerFor, reachFor } from './primer.js';

const KINDS: readonly ClientKind[] = ['claude-code', 'codex', 'claude-desktop', 'claude-desktop-folder', 'gemini', 'other'];

it('every kind of client gets a primer that fits in the instructions it keeps', () => {
  for (const kind of KINDS) expect({ kind, fits: primerFor(kind).length <= 4_096 }).toEqual({ kind, fits: true });
});

it("tells Claude Desktop in a chat to build through Onlook, and in a folder to write with its own tools", () => {
  const chat = primerFor('claude-desktop');
  expect(chat).toContain('create_project');
  expect(chat).toContain("Onlook's file tools");
  expect(chat).toContain('capture_frame or read_frame');
  const folder = primerFor('claude-desktop-folder');
  expect(folder).toContain('your own tools');
  expect(folder).toContain('any other Project Onlook holds');
  expect(folder).not.toContain('Linux VM');
});

it('tells an agent relayed through Onlook Cloud the same thing about a new Project whatever its kind, naming no client (ONL-3607)', () => {
  const said = new Set(KINDS.map((kind) => reachFor(kind, '/Projects/page', 'cloud')));
  expect(said.size).toBe(1);
  for (const client of ['Claude', 'Codex', 'ChatGPT', 'Antigravity', 'Gemini', 'agy']) expect([...said][0]).not.toContain(client);
  expect(new Set(KINDS.map((kind) => reachFor(kind, '/Projects/page', 'local'))).size).toBeGreaterThan(1);
});

it('tells only an agent on this Mac with a shell about the run tools, in its primer and its guide', () => {
  for (const kind of ['claude-code', 'codex', 'gemini', 'claude-desktop-folder', 'other'] as const) {
    expect({ kind, primer: primerFor(kind).includes('run_project_setup'), guide: guideText(kind, 'local', '/Projects').includes('run_project_setup') }).toEqual({ kind, primer: true, guide: true });
  }
  expect(primerFor('claude-desktop')).not.toContain('run_project_setup');
  expect(guideText('claude-desktop', 'local', '/Projects')).not.toContain('run_project_setup');
  for (const kind of KINDS) expect(guideText(kind, 'cloud', '/Projects')).not.toContain('run_project_setup');
});

it("names Onlook's projects folder in a local guide only", () => {
  expect(guideText('claude-code', 'local', '/Projects/here')).toContain('/Projects/here');
  expect(guideText('claude-code', 'cloud', '/Projects/here')).not.toContain('/Projects/here');
});
