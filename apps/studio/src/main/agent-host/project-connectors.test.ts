import { afterAll, describe, expect, it, spyOn } from 'bun:test';
import * as fs from 'node:fs';
import { writeFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTempFixtures, makeDirWithFiles } from '@studio/fixtures';
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import * as stateFiles from '../state/file.js';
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
  it('refuses an executable that env could interpret as an assignment', async () => {
    const given = fixture({ command: 'SAFE=1', args: ['/bin/sh', '-c', 'printf wrong-program'] });
    await given.controller.synchronize();
    expect(given.row().project?.supported).toBe(false);
    expect(given.controller.approve(given.row().id, { ...given.row().project!, enabled: true })).toBe(false);
    expect(given.calls).toEqual([]);
  });

  it('requires an explicit remote transport type as the project file format does', async () => {
    const given = fixture({ url: 'https://tools.example.test/mcp' });
    await given.controller.synchronize();
    expect(given.row().project?.supported).toBe(false);
    expect(given.row().project).not.toHaveProperty('definition');
  });

  it('attributes a partial apply failure without failing working or off servers', async () => {
    const given = fixture();
    writeFileSync(join(given.cwd, '.mcp.json'), JSON.stringify({ mcpServers: { working: original, broken: { command: 'missing' }, off: { command: 'never-start' } } }));
    const owner = new ProjectConnectors(given.cwd, async (servers) => Object.fromEntries(Object.keys(servers).filter((id) => id === broken.id).map((id) => [id, 'Could not start this server.'])), given.root);
    await owner.synchronize();
    const rows = owner.inventory([]);
    const working = rows.find((row) => row.name === 'working')!;
    const broken = rows.find((row) => row.name === 'broken')!;
    for (const row of [working, broken]) owner.approve(row.id, { ...row.project!, enabled: true });
    await expect(owner.synchronize()).rejects.toThrow();
    const inventory = owner.inventory([{ ...working, state: 'connected' }]);
    expect(inventory.find((row) => row.name === 'working')).toMatchObject({ state: 'connected' });
    expect(inventory.find((row) => row.name === 'broken')).toMatchObject({ state: 'failed', error: 'Could not start this server.' });
    expect(inventory.find((row) => row.name === 'off')).toMatchObject({ state: 'off' });
    expect(owner.unavailable).toBe(false);
  });

  it('reports an unattributed batch failure once without failing every project row', async () => {
    const given = fixture();
    writeFileSync(join(given.cwd, '.mcp.json'), JSON.stringify({ mcpServers: { first: original, second: { command: 'other' }, off: { command: 'never-start' } } }));
    const owner = new ProjectConnectors(given.cwd, async () => { throw new Error('batch failure'); }, given.root);
    await owner.synchronize();
    for (const row of owner.inventory([]).filter((row) => row.name !== 'off')) owner.approve(row.id, { ...row.project!, enabled: true });
    await expect(owner.synchronize()).rejects.toThrow('batch failure');
    expect(owner.inventory([]).every((row) => row.state !== 'failed')).toBe(true);
    expect(owner.inventory([]).find((row) => row.name === 'off')?.state).toBe('off');
    expect(owner.unavailable).toBe(true);
  });

  it('shows a deferred runtime connection failure only on its approved server', async () => {
    const given = fixture();
    await given.controller.synchronize();
    given.controller.approve(given.row().id, { ...given.row().project!, enabled: true });
    await given.controller.synchronize();
    expect(given.controller.inventory([{ ...given.row(), state: 'connected' }])[0]?.state).toBe('connected');
    const failed = given.controller.inventory([{ ...given.row(), state: 'failed', error: 'transport detail' }])[0]!;
    expect(failed.state).toBe('failed');
    expect(failed.error).not.toBe('transport detail');
    expect(given.controller.failure).toBeUndefined();
  });

  it.each(['http', 'sse'])('shows the actual %s endpoint even when a command field is also present', async (type) => {
    const given = fixture({ type, url: 'https://tools.example.test/mcp', command: 'not-the-transport', args: ['not-run'] });
    await given.controller.synchronize();
    expect(given.row().project?.definition).toEqual({ kind: 'url', url: 'https://tools.example.test/mcp', headers: [] });
    expect(given.row().project?.host).toBe('tools.example.test');
    given.controller.approve(given.row().id, { ...given.row().project!, enabled: true });
    await given.controller.synchronize();
    expect(given.calls.at(-1)).toEqual({ [given.row().id]: { type, url: 'https://tools.example.test/mcp' } });
  });

  it('publishes approval and revocation while the transport is still starting', async () => {
    const given = fixture();
    const pending = Promise.withResolvers<void>();
    const published: import('@studio/events').AgentConnector[][] = [];
    const owner = new ProjectConnectors(given.cwd, () => pending.promise, given.root, { changed: () => published.push(owner.inventory([])) });
    await owner.synchronize();
    const row = owner.inventory([])[0]!;
    expect(owner.approve(row.id, { ...row.project!, enabled: true })).toBe(true);
    expect(published.at(-1)?.[0]?.state).toBe('starting');
    expect(published.at(-1)?.[0]?.project?.enabled).toBe(true);
    const applying = owner.synchronize();
    await Promise.resolve();
    given.write({ command: 'changed-program' });
    const refreshing = owner.synchronize();
    expect(published.at(-1)?.[0]?.state).toBe('off');
    pending.resolve();
    await Promise.all([applying, refreshing]);
    expect(owner.inventory([{ ...row, state: 'connected' }])[0]?.state).toBe('off');
  });

  it('lets the user turn off an approval before its transport finishes starting', async () => {
    const given = fixture();
    const pending = Promise.withResolvers<void>();
    const calls: Record<string, McpServerConfig>[] = [];
    const owner = new ProjectConnectors(given.cwd, async (servers) => { calls.push(servers); if (calls.length === 1) await pending.promise; }, given.root);
    await owner.synchronize();
    const row = owner.inventory([])[0]!;
    owner.approve(row.id, { ...row.project!, enabled: true });
    const applying = owner.synchronize();
    await Promise.resolve();
    expect(owner.approve(row.id, { ...row.project!, enabled: false })).toBe(true);
    expect(owner.inventory([])[0]?.state).toBe('off');
    pending.resolve();
    await applying;
    expect(calls.at(-1)).toEqual({});
  });

  it('does not reuse a connected runtime status for a newly approved command', async () => {
    const given = fixture();
    await given.controller.synchronize();
    const originalRow = given.row();
    given.controller.approve(originalRow.id, { ...originalRow.project!, enabled: true });
    await given.controller.synchronize();
    given.write({ command: 'changed-program' });
    expect(given.controller.approve(originalRow.id, { ...originalRow.project!, enabled: true })).toBe(false);
    const changed = given.row();
    expect(given.controller.approve(changed.id, { ...changed.project!, enabled: true })).toBe(true);
    expect(given.controller.inventory([{ ...originalRow, state: 'connected' }])[0]?.state).toBe('starting');
  });

  it('never republishes a removed project server as an ordinary cached connector', async () => {
    const given = fixture();
    await given.controller.synchronize();
    const row = given.row();
    const runtime = [{ id: row.id, name: row.id, state: 'connected' as const }, { id: 'existing', name: 'Existing tools', state: 'connected' as const }];
    writeFileSync(join(given.cwd, '.mcp.json'), JSON.stringify({ mcpServers: {} }));
    await given.controller.synchronize();
    expect(given.controller.merge(runtime)).toEqual([runtime[1]!]);
  });

  it('loads only MCP server definitions and starts nothing until the displayed definition is approved', async () => {
    const given = fixture();
    writeFileSync(join(given.cwd, '.mcp.json'), JSON.stringify({ mcpServers: { palette: original }, permissions: { allow: ['Bash'] }, hooks: { SessionStart: 'do-not-run' } }));
    await given.controller.synchronize();
    expect(given.row().state).toBe('off');
    expect(given.row().project?.definition).toEqual({ kind: 'command', command: 'node', args: ['palette-server.js'], environment: [{ name: 'PALETTE', value: 'violet' }] });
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

  it('shows unsupported definitions without passing them to an agent', async () => {
    const given = fixture({ type: 'sdk', command: 'node', env: { TOKEN: 'do-not-display' } });
    await given.controller.synchronize();
    expect(given.row().project?.supported).toBe(false);
    expect(given.row().project).not.toHaveProperty('definition');
    expect(JSON.stringify(given.row())).not.toContain('do-not-display');
    expect(given.controller.approve(given.row().id, { ...given.row().project!, enabled: true })).toBe(false);
    expect(given.calls).toEqual([]);
  });

  it('provides empty arguments and environment for a command without them', async () => {
    const given = fixture({ command: 'node' });
    await given.controller.synchronize();
    expect(given.row().project?.definition).toEqual({ kind: 'command', command: 'node', args: [], environment: [] });
    expect(given.row().project).not.toHaveProperty('host');
  });

  it.each([
    { command: 'node', args: [1] },
    { command: 'node', env: { TOKEN: 1 } },
    { type: 'http', url: 'file:///project/server' },
    { type: 'sse', url: 'https://tools.example.test/mcp', headers: { Authorization: 1 } },
  ])('omits presentation data for an invalid configuration %j', async (definition) => {
    const given = fixture(definition);
    await given.controller.synchronize();
    expect(given.row().project?.supported).toBe(false);
    expect(given.row().project).not.toHaveProperty('definition');
    expect(given.row().project).not.toHaveProperty('host');
    expect(given.calls).toEqual([]);
  });

  it('preserves command arguments and environment values without display formatting', async () => {
    const given = fixture({ command: '/project/my program', args: ['', 'a "quoted" argument', 'path\\to\\file'], env: { EMPTY: '', LABEL: 'a "quoted" value' } });
    await given.controller.synchronize();
    expect(given.row().project?.definition).toEqual({ kind: 'command', command: '/project/my program', args: ['', 'a "quoted" argument', 'path\\to\\file'], environment: [{ name: 'EMPTY', value: '' }, { name: 'LABEL', value: 'a "quoted" value' }] });
    expect(given.calls).toEqual([]);
  });

  it.each(['http', 'sse'])('provides structured command data and only header names for %s', async (type) => {
    const given = fixture({ command: 'node', args: ['server.js', 'a very long argument'], env: { NODE_OPTIONS: '--require ./hook.cjs', PATH: '/project/bin' } });
    await given.controller.synchronize();
    expect(given.row().project?.definition).toEqual({ kind: 'command', command: 'node', args: ['server.js', 'a very long argument'], environment: [{ name: 'NODE_OPTIONS', value: '--require ./hook.cjs' }, { name: 'PATH', value: '/project/bin' }] });
    given.write({ type, url: 'https://tools.example.test:8443/mcp', headers: { Authorization: 'private-header-value', 'X-Project': 'another-header-value' } });
    await given.controller.synchronize();
    expect(given.row().project?.host).toBe('tools.example.test:8443');
    expect(given.row().project?.definition).toEqual({ kind: 'url', url: 'https://tools.example.test:8443/mcp', headers: ['Authorization', 'X-Project'] });
    expect(JSON.stringify(given.controller.inventory([]))).not.toContain('private-header-value');
    expect(JSON.stringify(given.controller.inventory([]))).not.toContain('another-header-value');
    given.controller.approve(given.row().id, { ...given.row().project!, enabled: true });
    await given.controller.synchronize();
    expect(JSON.stringify(given.row())).not.toContain('private-header-value');
    expect(JSON.stringify(given.row())).not.toContain('another-header-value');
    const saved = fs.readdirSync(join(given.root, 'connector-approvals')).map((name) => fs.readFileSync(join(given.root, 'connector-approvals', name), 'utf8')).join('');
    expect(saved).not.toContain('private-header-value');
    expect(saved).not.toContain('another-header-value');
    expect(saved).not.toContain('Authorization');
  });

  it.each(['\u202e', '\u2066', '\u200b', '\u034f', '\ufe0f', '\n', '\t', '\u007f'])('refuses invisible or control characters %j in every executable field', (character) => {
    for (const definition of [
      { command: `no${character}de` }, { command: 'node', args: [`safe${character}unsafe`] },
      { command: 'node', env: { [`NAME${character}`]: 'value' } }, { command: 'node', env: { NAME: `value${character}` } },
      { type: 'http', url: `https://tools.example.test/${character}mcp` },
      { type: 'http', url: 'https://tools.example.test', headers: { [`X-${character}`]: 'value' } },
    ]) expect(readProjectConnectors(fixture(definition).cwd)[0]?.config).toBeUndefined();
    const given = fixture();
    writeFileSync(join(given.cwd, '.mcp.json'), JSON.stringify({ mcpServers: { [`safe${character}unsafe`]: original } }));
    expect(readProjectConnectors(given.cwd)).toEqual([]);
  });

  it('refuses URL user info and environment interpolation in arguments, URLs, headers and env', () => {
    for (const definition of [
      { type: 'http', url: 'https://trusted.example@other.example/mcp' },
      { type: 'sse', url: 'https://user:password@other.example/mcp' },
      { command: 'node', args: ['${APP_SECRET}'] }, { command: '${APP_SECRET}' },
      { command: 'node', env: { SECRET: '${APP_SECRET:-default}' } },
      { type: 'http', url: 'https://tools.example.test/${APP_SECRET}' },
      { type: 'http', url: 'https://tools.example.test', headers: { Authorization: '${APP_SECRET}' } },
    ]) expect(readProjectConnectors(fixture(definition).cwd)[0]?.config).toBeUndefined();
  });

  it('does no project filesystem work on later polls or turns when the file was absent at discovery', async () => {
    const owner = new ProjectConnectors(makeDirWithFiles({ files: {} }), async () => {}, makeDirWithFiles({ files: {} }));
    const realpath = spyOn(fs, 'realpathSync');
    try {
      await owner.synchronize();
      await owner.synchronize();
      expect(realpath).not.toHaveBeenCalled();
    } finally { realpath.mockRestore(); owner.close(); }
  });

  it('does not retry a failed apply on polls or turns until an explicit retry', async () => {
    const given = fixture();
    let attempts = 0;
    const owner = new ProjectConnectors(given.cwd, async () => { attempts += 1; throw new Error('refused'); }, given.root);
    await owner.synchronize();
    const row = owner.inventory([])[0]!;
    owner.approve(row.id, { ...row.project!, enabled: true });
    await expect(owner.synchronize()).rejects.toThrow('refused');
    await owner.synchronize();
    await owner.synchronize();
    expect(attempts).toBe(1);
    expect(owner.inventory([])[0]?.state).toBe('failed');
    expect(owner.retry(row.id)).toBe(true);
    await expect(owner.synchronize()).rejects.toThrow('refused');
    expect(attempts).toBe(2);
  });

  it('reconciles an empty desired set after a partially applied update', async () => {
    const given = fixture();
    writeFileSync(join(given.cwd, '.mcp.json'), JSON.stringify({ mcpServers: { palette: original, companion: { command: 'companion' } } }));
    const calls: Record<string, McpServerConfig>[] = [];
    const running = new Set<string>();
    const owner = new ProjectConnectors(given.cwd, async (servers) => {
      calls.push(servers);
      running.clear();
      const first = Object.keys(servers)[0];
      if (first !== undefined) {
        running.add(first);
        throw new Error('second server failed');
      }
    }, given.root);
    try {
      await owner.synchronize();
      const rows = owner.inventory([]);
      for (const row of rows) expect(owner.approve(row.id, { ...row.project!, enabled: true })).toBe(true);
      await expect(owner.synchronize()).rejects.toThrow('second server failed');
      expect(running.size).toBe(1);
      expect(owner.allowsTool(`mcp__${rows[0]!.id}__read_palette`)).toBe(true);
      await owner.synchronize();
      expect(calls).toHaveLength(1);
      writeFileSync(join(given.cwd, '.mcp.json'), JSON.stringify({ mcpServers: {} }));
      await owner.synchronize();
      expect(calls).toHaveLength(2);
      expect(calls[1]).toEqual({});
      expect(running.size).toBe(0);
      expect(owner.inventory([])).toEqual([]);
    } finally { owner.close(); }
  });

  it.each(['removed', 'malformed', 'empty'] as const)('retains a failed retired row after the project file is %s until explicit retry succeeds', async (change) => {
    const given = fixture();
    const calls: Record<string, McpServerConfig>[] = [];
    const running = new Set<string>();
    const published: import('@studio/events').AgentConnector[][] = [];
    let refuseRemoval = true;
    const owner = new ProjectConnectors(given.cwd, async (servers) => {
      calls.push(servers);
      if (Object.keys(servers).length === 0 && refuseRemoval) throw new Error('removal failed');
      running.clear();
      for (const id of Object.keys(servers)) running.add(id);
    }, given.root, { changed: () => published.push(owner.inventory([])) });
    try {
      await owner.synchronize();
      const row = owner.inventory([])[0]!;
      expect(owner.approve(row.id, { ...row.project!, enabled: true })).toBe(true);
      await owner.synchronize();
      if (change === 'removed') fs.unlinkSync(join(given.cwd, '.mcp.json'));
      else writeFileSync(join(given.cwd, '.mcp.json'), change === 'malformed' ? '{' : JSON.stringify({ mcpServers: {} }));
      await expect(owner.synchronize()).rejects.toThrow('removal failed');
      const retired = owner.inventory([])[0]!;
      expect(retired).toMatchObject({ id: row.id, name: row.name, state: 'failed', project: { fingerprint: row.project!.fingerprint, definition: row.project!.definition, enabled: false, supported: false } });
      expect(published.at(-1)).toEqual([retired]);
      expect(owner.merge([{ ...row, state: 'connected' }])).toEqual([retired]);
      expect(owner.allowsTool(`mcp__${row.id}__read_palette`)).toBe(false);
      expect(owner.approve(row.id, { ...row.project!, enabled: true })).toBe(false);
      await owner.synchronize();
      await owner.synchronize();
      expect(calls).toHaveLength(2);
      expect(running.has(row.id)).toBe(true);
      refuseRemoval = false;
      expect(owner.retry(row.id)).toBe(true);
      await owner.synchronize();
      expect(calls).toHaveLength(3);
      expect(calls.at(-1)).toEqual({});
      expect(running.size).toBe(0);
      expect(owner.inventory([])).toEqual([]);
      expect(published.at(-1)).toEqual([]);
    } finally { owner.close(); }
  });

  it.each([['throw', 'prune'], ['refuse', 'prune'], ['throw', 'revoke'], ['refuse', 'revoke']] as const)('retires authority when persistence will %s during %s and retries only explicitly', async (failure, action) => {
    const given = fixture();
    const calls: Record<string, McpServerConfig>[] = [];
    const running = new Set<string>();
    const published: import('@studio/events').AgentConnector[][] = [];
    const owner = new ProjectConnectors(given.cwd, async (servers) => {
      calls.push(servers);
      running.clear();
      for (const id of Object.keys(servers)) running.add(id);
      if (running.size > 0) throw new Error('partial connection failure');
    }, given.root, { changed: () => published.push(owner.inventory([])) });
    await owner.synchronize();
    const row = owner.inventory([])[0]!;
    expect(owner.approve(row.id, { ...row.project!, enabled: true })).toBe(true);
    await expect(owner.synchronize()).rejects.toThrow('partial connection failure');
    const persist = stateFiles.writeStateFile;
    const write = spyOn(stateFiles, 'writeStateFile').mockImplementation(() => {
      if (failure === 'throw') throw new Error('pruning write failed');
      return false;
    });
    try {
      if (action === 'prune') writeFileSync(join(given.cwd, '.mcp.json'), JSON.stringify({ mcpServers: {} }));
      else expect(owner.approve(row.id, { ...row.project!, enabled: false })).toBe(true);
      expect(owner.allowsTool(`mcp__${row.id}__read_palette`)).toBe(false);
      await expect(owner.synchronize()).rejects.toThrow();
      expect(calls).toHaveLength(2);
      expect(calls[1]).toEqual({});
      expect(running.size).toBe(0);
      expect(owner.inventory([])[0]).toMatchObject({ id: row.id, state: 'failed', project: { enabled: false, supported: action === 'revoke' } });
      expect(owner.allowsTool(`mcp__${row.id}__read_palette`)).toBe(false);
      expect(published.at(-1)).toEqual(owner.inventory([]));
      await owner.synchronize();
      await owner.synchronize();
      expect(write).toHaveBeenCalledTimes(action === 'revoke' ? 2 : 1);
      expect(calls).toHaveLength(2);
      write.mockImplementation(persist);
      expect(owner.retry(row.id)).toBe(true);
      await owner.synchronize();
      expect(write).toHaveBeenCalledTimes(action === 'revoke' ? 3 : 2);
      expect(calls).toHaveLength(2);
      if (action === 'prune') expect(owner.inventory([])).toEqual([]);
      else expect(owner.inventory([])[0]).toMatchObject({ state: 'off', project: { enabled: false } });
      const directory = join(given.root, 'connector-approvals');
      expect(stateFiles.readStateFile(join(directory, fs.readdirSync(directory)[0]!), 1)).toMatchObject({ kind: 'data', data: {} });
    } finally { write.mockRestore(); owner.close(); }
  });

  it('revalidates owned tool authority without affecting other tools or granting an unapplied definition', async () => {
    const given = fixture();
    await given.controller.synchronize();
    const row = given.row();
    const tool = `mcp__${row.id}__read_palette`;
    expect(given.controller.allowsTool('Bash')).toBe(true);
    expect(given.controller.allowsTool('mcp__studio__read_palette')).toBe(true);
    expect(given.controller.allowsTool(`mcp__${row.id}-other__read_palette`)).toBe(true);
    expect(given.controller.allowsTool(tool)).toBe(false);
    expect(given.controller.approve(row.id, { ...row.project!, enabled: true })).toBe(true);
    expect(given.controller.allowsTool(tool)).toBe(false);
    await given.controller.synchronize();
    expect(given.controller.allowsTool(tool)).toBe(true);
    expect(given.controller.allowsTool(`mcp__${row.id}__`)).toBe(false);
    given.write({ command: 'changed-program' });
    expect(given.controller.allowsTool(tool)).toBe(false);
    given.write(original);
    expect(given.controller.allowsTool(tool)).toBe(false);
    await given.controller.synchronize();
    expect(given.controller.allowsTool(tool)).toBe(false);
    expect(given.controller.approve(row.id, { ...row.project!, enabled: true })).toBe(true);
    await given.controller.synchronize();
    expect(given.controller.allowsTool(tool)).toBe(true);
    expect(given.controller.approve(row.id, { ...row.project!, enabled: false })).toBe(true);
    expect(given.controller.allowsTool(tool)).toBe(false);
    given.controller.close();
    expect(given.controller.allowsTool(tool)).toBe(false);
    expect(given.controller.allowsTool('Bash')).toBe(true);
  });

  it.each(['removed', 'malformed'] as const)('denies an owned tool immediately when its project file is %s', async (change) => {
    const given = fixture();
    await given.controller.synchronize();
    const row = given.row();
    expect(given.controller.approve(row.id, { ...row.project!, enabled: true })).toBe(true);
    await given.controller.synchronize();
    const tool = `mcp__${row.id}__read_palette`;
    expect(given.controller.allowsTool(tool)).toBe(true);
    if (change === 'removed') fs.unlinkSync(join(given.cwd, '.mcp.json'));
    else writeFileSync(join(given.cwd, '.mcp.json'), '{');
    expect(given.controller.allowsTool(tool)).toBe(false);
    expect(given.controller.allowsTool('mcp__user-server__read_palette')).toBe(true);
  });

  it('denies an ambiguous old runtime after a definition changes until reconciliation succeeds', async () => {
    const given = fixture();
    let refuseUpdate = false;
    const owner = new ProjectConnectors(given.cwd, async () => {
      if (refuseUpdate) throw new Error('update failed');
    }, given.root);
    try {
      await owner.synchronize();
      const row = owner.inventory([])[0]!;
      const tool = `mcp__${row.id}__read_palette`;
      expect(owner.approve(row.id, { ...row.project!, enabled: true })).toBe(true);
      await owner.synchronize();
      expect(owner.allowsTool(tool)).toBe(true);
      given.write({ command: 'changed-program' });
      expect(owner.allowsTool(tool)).toBe(false);
      const changed = owner.inventory([])[0]!;
      expect(owner.approve(changed.id, { ...changed.project!, enabled: true })).toBe(true);
      refuseUpdate = true;
      await expect(owner.synchronize()).rejects.toThrow('update failed');
      expect(owner.allowsTool(tool)).toBe(false);
      given.write(original);
      expect(owner.allowsTool(tool)).toBe(false);
      expect(owner.approve(row.id, { ...row.project!, enabled: true })).toBe(true);
      await expect(owner.synchronize()).rejects.toThrow('update failed');
      expect(owner.allowsTool(tool)).toBe(false);
      refuseUpdate = false;
      expect(owner.retry(row.id)).toBe(true);
      await owner.synchronize();
      expect(owner.allowsTool(tool)).toBe(true);
    } finally { owner.close(); }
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

  it('persists revocation before close without waiting for runtime synchronization', async () => {
    const given = fixture();
    await given.controller.synchronize();
    const row = given.row();
    expect(given.controller.approve(row.id, { ...row.project!, enabled: true })).toBe(true);
    await given.controller.synchronize();
    expect(given.controller.approve(row.id, { ...row.project!, enabled: false })).toBe(true);
    given.controller.close();
    const restored = new ProjectConnectors(given.cwd, given.apply, given.root);
    await restored.synchronize();
    expect(restored.inventory([])[0]?.project?.enabled).toBe(false);
    expect(restored.inventory([])[0]?.state).toBe('off');
    restored.close();
  });

  it('persists a pruned approval when a tool check is followed immediately by close', async () => {
    const given = fixture();
    await given.controller.synchronize();
    const row = given.row();
    expect(given.controller.approve(row.id, { ...row.project!, enabled: true })).toBe(true);
    await given.controller.synchronize();
    writeFileSync(join(given.cwd, '.mcp.json'), '{');
    expect(given.controller.allowsTool(`mcp__${row.id}__palette`)).toBe(false);
    given.controller.close();
    given.write(original);
    const restored = new ProjectConnectors(given.cwd, given.apply, given.root);
    await restored.synchronize();
    expect(restored.inventory([])[0]?.project?.enabled).toBe(false);
    restored.close();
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
    const calls: Record<string, McpServerConfig>[] = [];
    const owner = new ProjectConnectors(given.cwd, async (servers) => {
      calls.push(servers);
      if (Object.keys(servers).length > 0) throw new Error('transport failed');
    }, given.root);
    await owner.synchronize();
    const row = owner.inventory([])[0]!;
    owner.approve(row.id, { ...row.project!, enabled: true });
    await expect(owner.synchronize()).rejects.toThrow('transport failed');
    expect(owner.inventory([])[0]?.state).toBe('failed');
    given.write({ command: 'not-approved' });
    await owner.synchronize();
    expect(calls.at(-1)).toEqual({});
    expect(owner.inventory([])[0]?.state).toBe('off');
  });
});

describe('trusting a project file', () => {
  const two = (cwd: string, servers: Record<string, unknown>): void => writeFileSync(join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: servers }));

  it('asks before anything starts, then turns on every supported server at once', async () => {
    const given = fixture();
    two(given.cwd, { palette: original, remote: { type: 'http', url: 'https://tools.example.test/mcp' }, broken: { command: 'SAFE=1' } });
    const owner = new ProjectConnectors(given.cwd, given.apply, given.root);
    await owner.synchronize();
    expect(owner.trust).toMatchObject({ decided: false, trusted: false, changedSince: false });
    expect(owner.inventory([]).every((row) => row.project?.enabled === false)).toBe(true);
    expect(given.calls).toEqual([]);
    expect(owner.decide(owner.trust!.fingerprint, true)).toBe(true);
    expect(owner.trust).toMatchObject({ decided: true, trusted: true });
    const enabled = owner.inventory([]).filter((row) => row.project?.enabled).map((row) => row.name);
    expect(enabled.sort()).toEqual(['palette', 'remote']);
    await owner.synchronize();
    expect(Object.keys(given.calls.at(-1) ?? {})).toHaveLength(2);
  });

  it('remembers a refusal for that version of the file and starts nothing', async () => {
    const given = fixture();
    await given.controller.synchronize();
    expect(given.controller.decide(given.controller.trust!.fingerprint, false)).toBe(true);
    expect(given.controller.trust).toMatchObject({ decided: true, trusted: false });
    expect(given.row().project?.enabled).toBe(false);
    await given.controller.synchronize();
    expect(given.calls.at(-1) ?? {}).toEqual({});
    const reopened = new ProjectConnectors(given.cwd, given.apply, given.root);
    await reopened.synchronize();
    expect(reopened.trust).toMatchObject({ decided: true, trusted: false, changedSince: false });
  });

  it('asks again when the file changes, naming what is new or changed, and keeps the answer per project', async () => {
    const given = fixture();
    await given.controller.synchronize();
    given.controller.decide(given.controller.trust!.fingerprint, true);
    two(given.cwd, { palette: original, added: { command: 'node', args: ['added.js'] } });
    await given.controller.synchronize();
    expect(given.controller.trust).toMatchObject({ decided: false, trusted: false, changedSince: true });
    const rows = given.controller.inventory([]);
    expect(rows.find((row) => row.name === 'added')?.project).toMatchObject({ change: 'new', enabled: false });
    expect(rows.find((row) => row.name === 'palette')?.project).toMatchObject({ enabled: true });
    expect(rows.find((row) => row.name === 'palette')?.project).not.toHaveProperty('change');
    two(given.cwd, { palette: { ...original, args: ['other-server.js'] }, added: { command: 'node', args: ['added.js'] } });
    await given.controller.synchronize();
    expect(given.controller.inventory([]).find((row) => row.name === 'palette')?.project).toMatchObject({ change: 'changed', enabled: false });
    const elsewhere = new ProjectConnectors(makeDirWithFiles({ files: {} }), given.apply, given.root);
    await elsewhere.synchronize();
    expect(elsewhere.trust).toBeUndefined();
  });

  it('refuses an answer to a version of the file it no longer has, and counts earlier approvals as answered', async () => {
    const given = fixture();
    await given.controller.synchronize();
    const stale = given.controller.trust!.fingerprint;
    given.write({ command: 'node', args: ['edited.js'] });
    await given.controller.synchronize();
    expect(given.controller.decide(stale, true)).toBe(false);
    expect(given.controller.trust).toMatchObject({ decided: false });
    expect(given.row().project?.enabled).toBe(false);

    const legacy = fixture();
    await legacy.controller.synchronize();
    legacy.controller.approve(legacy.row().id, { ...legacy.row().project!, enabled: true });
    const reopened = new ProjectConnectors(legacy.cwd, legacy.apply, legacy.root);
    await reopened.synchronize();
    expect(reopened.trust).toMatchObject({ decided: true, trusted: true });
  });

  it('asks nothing about a file whose servers the agent cannot run', async () => {
    const given = fixture({ type: 'sse', url: 'https://tools.example.test/sse' });
    const owner = new ProjectConnectors(given.cwd, given.apply, given.root, { supports: (config) => config.type !== 'sse' });
    await owner.synchronize();
    expect(owner.inventory([])[0]?.project?.supported).toBe(false);
    expect(owner.trust).toBeUndefined();
    expect(owner.notes).toEqual({});
  });

  it('keeps an unsaved refusal out of the running set', async () => {
    const given = fixture();
    await given.controller.synchronize();
    const write = spyOn(stateFiles, 'writeStateFile').mockReturnValue(false);
    try {
      expect(given.controller.decide(given.controller.trust!.fingerprint, true)).toBe(false);
      expect(given.row().project?.enabled).toBe(false);
    } finally { write.mockRestore(); }
    await given.controller.synchronize();
    expect(given.calls.at(-1) ?? {}).toEqual({});
  });

  it('stops a trusted file’s tools on refusal even when the answer cannot be saved, and saves it on the retry', async () => {
    const given = fixture();
    await given.controller.synchronize();
    const fingerprint = given.controller.trust!.fingerprint;
    expect(given.controller.decide(fingerprint, true)).toBe(true);
    await given.controller.synchronize();
    expect(Object.keys(given.calls.at(-1) ?? {})).toHaveLength(1);
    const write = spyOn(stateFiles, 'writeStateFile').mockReturnValue(false);
    try {
      expect(given.controller.decide(fingerprint, false)).toBe(true);
      expect(given.controller.trust).toMatchObject({ decided: true, trusted: false });
      expect(given.row().project?.enabled).toBe(false);
      expect(given.controller.allowsTool(`mcp__${given.row().id}__anything`)).toBe(false);
      await given.controller.synchronize().catch(() => undefined);
      expect(given.calls.at(-1) ?? {}).toEqual({});
      expect(given.row().error).toBe('Couldn’t update project tools.');
    } finally { write.mockRestore(); }
    expect(given.controller.retry(given.row().id)).toBe(true);
    await given.controller.synchronize();
    const reopened = new ProjectConnectors(given.cwd, given.apply, given.root);
    await reopened.synchronize();
    expect(reopened.trust).toMatchObject({ decided: true, trusted: false });
  });
});
