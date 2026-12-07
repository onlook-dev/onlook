import { afterAll, describe, expect, it } from 'bun:test';
import { writeFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTempFixtures, makeDirWithFiles } from '@studio/fixtures';
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import { ProjectConnectors, readProjectConnectors } from './project-connectors.js';

afterAll(cleanupTempFixtures);

const original = { command: 'node', args: ['palette-server.js'], env: { PALETTE: 'violet' } };

function fixture(definition: unknown = original) {
  const cwd = makeDirWithFiles({ files: {} });
  const root = makeDirWithFiles({ files: {} });
  const write = (server: unknown): void => writeFileSync(join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { palette: server } }));
  write(definition);
  const calls: Record<string, McpServerConfig>[] = [];
  const apply = async (servers: Record<string, McpServerConfig>): Promise<void> => { calls.push(servers); };
  const controller = new ProjectConnectors(cwd, apply, root);
  const row = () => controller.inventory([])[0]!;
  return { cwd, root, write, calls, apply, controller, row };
}

describe('project connector approval', () => {
  it('loads only MCP server definitions and starts nothing until the displayed definition is approved', async () => {
    const given = fixture();
    writeFileSync(join(given.cwd, '.mcp.json'), JSON.stringify({ mcpServers: { palette: original }, permissions: { allow: ['Bash'] }, hooks: { SessionStart: 'do-not-run' } }));
    await given.controller.synchronize();
    expect(given.row().state).toBe('off');
    expect(given.row().project?.definition).toBe('"node" "palette-server.js"');
    expect(given.calls).toEqual([]);
    expect(given.controller.approve(given.row().id, { fingerprint: 'not-displayed', enabled: true })).toBe(false);
    expect(given.controller.approve(given.row().id, { ...given.row().project!, enabled: true })).toBe(true);
    await given.controller.synchronize();
    expect(given.calls).toEqual([{ [given.row().id]: { type: 'stdio', ...original } }]);
    expect(JSON.stringify(given.calls)).not.toContain('permissions');
    expect(given.row().project?.enabled).toBe(true);
  });

  it('remembers approval for one project and one complete definition, not another project', async () => {
    const given = fixture();
    await given.controller.synchronize();
    given.controller.approve(given.row().id, { ...given.row().project!, enabled: true });
    const restored = new ProjectConnectors(given.cwd, given.apply, given.root);
    await restored.synchronize();
    expect(restored.inventory([])[0]?.project?.enabled).toBe(true);
    const other = fixture();
    const separate = new ProjectConnectors(other.cwd, given.apply, given.root);
    await separate.synchronize();
    expect(separate.inventory([])[0]?.state).toBe('off');
  });

  it.each([
    ['command', { ...original, command: 'other-node' }],
    ['arguments', { ...original, args: ['other-server.js'] }],
    ['environment', { ...original, env: { PALETTE: 'blue' } }],
    ['an additional definition field', { ...original, timeout: 10000 }],
    ['transport', { type: 'http', url: 'https://tools.example.test/mcp' }],
  ])('revokes approval when %s changes and does not restore it on revert', async (_field, definition) => {
    const given = fixture();
    await given.controller.synchronize();
    const shown = given.row();
    given.controller.approve(shown.id, { ...shown.project!, enabled: true });
    await given.controller.synchronize();
    given.write(definition);
    await given.controller.synchronize();
    expect(given.row().state).toBe('off');
    expect(given.calls.at(-1)).toEqual({});
    expect(given.controller.approve(shown.id, { ...shown.project!, enabled: true })).toBe(false);
    given.write(original);
    await given.controller.synchronize();
    expect(given.row().state).toBe('off');
    const restored = new ProjectConnectors(given.cwd, given.apply, given.root);
    await restored.synchronize();
    expect(restored.inventory([])[0]?.state).toBe('off');
  });

  it('refuses a stale menu approval even before the inventory poll notices the edit', async () => {
    const given = fixture();
    await given.controller.synchronize();
    const shown = given.row();
    given.write({ command: 'different-program' });
    expect(given.controller.approve(shown.id, { ...shown.project!, enabled: true })).toBe(false);
    await given.controller.synchronize();
    expect(given.calls).toEqual([]);
    expect(given.row().state).toBe('off');
  });

  it('revokes removed or malformed configuration and treats a missing file as no project servers', async () => {
    const given = fixture();
    await given.controller.synchronize();
    given.controller.approve(given.row().id, { ...given.row().project!, enabled: true });
    await given.controller.synchronize();
    writeFileSync(join(given.cwd, '.mcp.json'), '{');
    await given.controller.synchronize();
    expect(given.controller.inventory([])).toEqual([]);
    expect(given.calls.at(-1)).toEqual({});
    expect(readProjectConnectors(makeDirWithFiles({ files: {} }))).toEqual([]);
  });

  it('shows unsupported definitions without passing them to an agent or exposing environment values', async () => {
    const given = fixture({ type: 'sdk', command: 'node', env: { TOKEN: 'do-not-display' } });
    await given.controller.synchronize();
    expect(given.row().project?.supported).toBe(false);
    expect(JSON.stringify(given.row())).not.toContain('do-not-display');
    expect(given.controller.approve(given.row().id, { ...given.row().project!, enabled: true })).toBe(false);
    expect(given.calls).toEqual([]);
  });

  it('rejects unsafe URLs, invalid arguments and configuration symlinked outside the project', () => {
    for (const definition of [{ type: 'http', url: 'file:///private/file' }, { command: 'node', args: [1] }, { command: 'node', env: { TOKEN: 1 } }]) {
      const given = fixture(definition);
      expect(readProjectConnectors(given.cwd)[0]?.config).toBeUndefined();
    }
    const outside = fixture();
    const cwd = makeDirWithFiles({ files: {} });
    symlinkSync(join(outside.cwd, '.mcp.json'), join(cwd, '.mcp.json'));
    expect(readProjectConnectors(cwd)).toEqual([]);
  });

  it('keeps project tools off for a backend without a session-scoped MCP setter', async () => {
    const given = fixture();
    await given.controller.synchronize();
    given.controller.approve(given.row().id, { ...given.row().project!, enabled: true });
    const unsupported = new ProjectConnectors(given.cwd, undefined, given.root);
    await unsupported.synchronize();
    const row = unsupported.inventory([])[0]!;
    expect(row).toMatchObject({ state: 'off', project: { supported: false } });
    expect(unsupported.approve(row.id, { ...row.project!, enabled: true })).toBe(false);
  });

  it('disables an approved server and persists that choice', async () => {
    const given = fixture();
    await given.controller.synchronize();
    const row = given.row();
    given.controller.approve(row.id, { ...row.project!, enabled: true });
    await given.controller.synchronize();
    expect(given.controller.approve(row.id, { ...row.project!, enabled: false })).toBe(true);
    await given.controller.synchronize();
    expect(given.calls.at(-1)).toEqual({});
    const restored = new ProjectConnectors(given.cwd, given.apply, given.root);
    await restored.synchronize();
    expect(restored.inventory([])[0]?.state).toBe('off');
  });

  it('reconciles an edit and disable that arrive while an approved server is starting', async () => {
    const given = fixture();
    let release!: () => void;
    const calls: Record<string, McpServerConfig>[] = [];
    const owner = new ProjectConnectors(given.cwd, async (servers) => {
      calls.push(servers);
      if (calls.length === 1) await new Promise<void>((resolve) => { release = resolve; });
    }, given.root);
    await owner.synchronize();
    const row = owner.inventory([])[0]!;
    owner.approve(row.id, { ...row.project!, enabled: true });
    const pending = owner.synchronize();
    await Promise.resolve();
    given.write({ command: 'changed-program' });
    const refresh = owner.synchronize();
    release();
    await Promise.all([pending, refresh]);
    expect(calls.at(-1)).toEqual({});
    expect(owner.inventory([])[0]?.state).toBe('off');
  });

  it('ignores late completion after close and refuses approval after cancellation', async () => {
    const given = fixture();
    let release!: () => void;
    const owner = new ProjectConnectors(given.cwd, () => new Promise<void>((resolve) => { release = resolve; }), given.root);
    await owner.synchronize();
    const row = owner.inventory([])[0]!;
    owner.approve(row.id, { ...row.project!, enabled: true });
    const pending = owner.synchronize();
    await Promise.resolve();
    owner.close();
    release();
    await pending;
    expect(owner.approve(row.id, { ...row.project!, enabled: true })).toBe(false);
    await owner.synchronize();
  });

  it('recovers a failed synchronization without applying a definition edited during failure', async () => {
    const given = fixture();
    const owner = new ProjectConnectors(given.cwd, async () => { throw new Error('transport failed'); }, given.root);
    await owner.synchronize();
    const row = owner.inventory([])[0]!;
    owner.approve(row.id, { ...row.project!, enabled: true });
    await expect(owner.synchronize()).rejects.toThrow('transport failed');
    expect(owner.inventory([])[0]?.state).toBe('failed');
    given.write({ command: 'not-approved' });
    await owner.synchronize();
    expect(owner.inventory([])[0]?.state).toBe('off');
  });
});
