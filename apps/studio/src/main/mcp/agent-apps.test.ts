import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { agentAppPaths, agentAppRow, ANTIGRAVITY_ALLOW, CLAUDE_CODE_ALLOW, CODEX_APPROVAL_LINE, connectAgentApp, removeAgentApp, type AgentAppHost } from './agent-apps.js';
import type { McpConnectionFile } from './server.js';

const TOKEN = 'a'.repeat(32);
const CONNECTION: McpConnectionFile = {
  url: 'http://127.0.0.1:47820/mcp',
  tokenUrl: `http://127.0.0.1:47820/mcp/${TOKEN}`,
  token: TOKEN,
  port: 47820,
  pid: 1,
  stdio: { command: '/usr/local/bin/node', args: ['/state/mcp-bridge.mjs'] },
};
const OTHER_PORT_URL = `http://127.0.0.1:5000/mcp/${TOKEN}`;
const OTHER_INSTALL_URL = `http://127.0.0.1:47820/mcp/${'b'.repeat(32)}`;
const BRIDGE = '/state/mcp-bridge.mjs';

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function write(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
}

const json = (path: string): Record<string, any> => JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>;

function codexTableOf(text: string): string | undefined {
  return /\[mcp_servers\.onlook\]\n[^[]*/.exec(text)?.[0];
}

interface Fake {
  host: AgentAppHost;
  paths: ReturnType<typeof agentAppPaths>;
  calls: string[];
  installed: Set<string>;
  connection: McpConnectionFile | undefined;
  failing: Set<string>;
}

/** Each CLI does to its own file what the real one does, so a test reads the files, never the calls alone. */
function fake(): Fake {
  const home = mkdtempSync(join(tmpdir(), 'agent-apps-'));
  homes.push(home);
  const paths = agentAppPaths({ home });
  const state: Fake = { host: undefined as never, paths, calls: [], installed: new Set(['claude', 'codex', 'agy', 'Claude.app', 'Antigravity.app']), connection: CONNECTION, failing: new Set() };
  const claude = (args: readonly string[]): number => {
    const file = agentAppPaths({ home }).claudeJson;
    const root = existsSync(file) ? json(file) : {};
    const servers = (root['mcpServers'] ?? {}) as Record<string, unknown>;
    if (args[1] === 'add-json') {
      if (args[4]! in servers) return 1;
      servers[args[4]!] = JSON.parse(args[5]!);
    } else if (args[1] === 'remove') {
      if (!(args[4]! in servers)) return 1;
      delete servers[args[4]!];
    }
    write(file, { ...root, mcpServers: servers });
    return 0;
  };
  const codex = (args: readonly string[]): number => {
    const text = existsSync(paths.codexConfig) ? readFileSync(paths.codexConfig, 'utf8') : '';
    const table = codexTableOf(text);
    if (args[1] === 'add') {
      write(paths.codexConfig, `${table === undefined ? text : text.replace(table, '')}[mcp_servers.onlook]\nurl = "${args[4]!}"\n`);
      return 0;
    }
    if (args[1] === 'remove') {
      if (table === undefined) return 1;
      write(paths.codexConfig, text.replace(table, ''));
      return 0;
    }
    const mode = /default_tools_approval_mode = "(\w+)"/.exec(table ?? '')?.[1];
    return table !== undefined && (mode === undefined || ['auto', 'prompt', 'writes', 'approve'].includes(mode)) ? 0 : 1;
  };
  state.host = {
    places: { home },
    find: (bin) => (state.installed.has(bin) ? `/bin/${bin}` : undefined),
    hasApp: (bundle) => state.installed.has(bundle),
    connection: () => state.connection,
    ownership: () => ({ token: TOKEN, bridge: BRIDGE }),
    records: join(home, '.onlook-records'),
    run: (bin, args) => {
      state.calls.push([bin, ...args.slice(0, 2)].join(' '));
      if (state.failing.has(bin)) return Promise.resolve({ code: 1 });
      return Promise.resolve({ code: bin === 'claude' ? claude(args) : codex(args) });
    },
  };
  return state;
}

describe('Claude Code', () => {
  test('connect adds Onlook through the CLI and its allow rule to the settings file, keeping the person’s other rules', async () => {
    const app = fake();
    write(app.paths.claudeSettings, { permissions: { allow: ['Bash(ls:*)'] }, theme: 'dark' });
    const result = await connectAgentApp(app.host, { id: 'claude-code' });
    expect(result).toMatchObject({ ok: true, row: { entry: 'current' } });
    expect(json(app.paths.claudeJson)['mcpServers']['onlook']).toEqual({ type: 'http', url: CONNECTION.tokenUrl });
    expect(json(app.paths.claudeSettings)).toEqual({ permissions: { allow: ['Bash(ls:*)', CLAUDE_CODE_ALLOW] }, theme: 'dark' });
  });

  test('a second connect changes nothing and calls no CLI', async () => {
    const app = fake();
    await connectAgentApp(app.host, { id: 'claude-code' });
    const before = readFileSync(app.paths.claudeSettings, 'utf8');
    app.calls.length = 0;
    expect((await connectAgentApp(app.host, { id: 'claude-code' })).ok).toBe(true);
    expect(app.calls).toEqual([]);
    expect(readFileSync(app.paths.claudeSettings, 'utf8')).toBe(before);
  });

  test('an entry with this install’s token at another address reads stale and connect replaces it', async () => {
    const app = fake();
    write(app.paths.claudeJson, { mcpServers: { onlook: { type: 'http', url: OTHER_PORT_URL } } });
    expect(agentAppRow(app.host, 'claude-code').entry).toBe('stale');
    expect((await connectAgentApp(app.host, { id: 'claude-code' })).ok).toBe(true);
    expect(json(app.paths.claudeJson)['mcpServers']['onlook']['url']).toBe(CONNECTION.tokenUrl);
  });

  test('an onlook entry Onlook did not write is left alone unless the person asks to replace it', async () => {
    const app = fake();
    write(app.paths.claudeJson, { mcpServers: { onlook: { type: 'http', url: 'https://example.com/mcp' } } });
    expect(await connectAgentApp(app.host, { id: 'claude-code' })).toMatchObject({ ok: false, failure: 'foreign' });
    expect(json(app.paths.claudeJson)['mcpServers']['onlook']['url']).toBe('https://example.com/mcp');
    expect((await connectAgentApp(app.host, { id: 'claude-code', replace: true })).ok).toBe(true);
  });

  test('settings that do not parse stop the connect before the CLI runs', async () => {
    const app = fake();
    write(app.paths.claudeSettings, '{ "permissions": ');
    expect(await connectAgentApp(app.host, { id: 'claude-code' })).toMatchObject({ ok: false, failure: 'unreadable' });
    expect(app.calls).toEqual([]);
    expect(readFileSync(app.paths.claudeSettings, 'utf8')).toBe('{ "permissions": ');
  });

  test('the file holding the token ends at mode 600', async () => {
    const app = fake();
    write(app.paths.claudeJson, { numStartups: 3 });
    chmodSync(app.paths.claudeJson, 0o644);
    await connectAgentApp(app.host, { id: 'claude-code' });
    expect(statSync(app.paths.claudeJson).mode & 0o777).toBe(0o600);
  });

  test('remove takes out Onlook’s entry and rule and nothing else', async () => {
    const app = fake();
    write(app.paths.claudeSettings, { permissions: { allow: ['Bash(ls:*)'] } });
    await connectAgentApp(app.host, { id: 'claude-code' });
    expect(await removeAgentApp(app.host, 'claude-code')).toMatchObject({ ok: true, row: { entry: 'none' } });
    expect(json(app.paths.claudeSettings)).toEqual({ permissions: { allow: ['Bash(ls:*)'] } });
  });

  test('remove leaves an onlook entry Onlook did not write, and its rule', async () => {
    const app = fake();
    write(app.paths.claudeJson, { mcpServers: { onlook: { type: 'stdio', command: 'their-server' } } });
    write(app.paths.claudeSettings, { permissions: { allow: [CLAUDE_CODE_ALLOW] } });
    expect((await removeAgentApp(app.host, 'claude-code')).ok).toBe(true);
    expect(app.calls).toEqual([]);
    expect(json(app.paths.claudeSettings)['permissions']['allow']).toEqual([CLAUDE_CODE_ALLOW]);
  });

  test('a settings file reached through a link is written through it', async () => {
    const app = fake();
    const real = join(app.host.places.home, 'dotfiles', 'settings.json');
    write(real, { permissions: { allow: [] } });
    mkdirSync(dirname(app.paths.claudeSettings), { recursive: true });
    symlinkSync(real, app.paths.claudeSettings);
    await connectAgentApp(app.host, { id: 'claude-code' });
    expect(json(real)['permissions']['allow']).toEqual([CLAUDE_CODE_ALLOW]);
  });
});

describe('Codex', () => {
  test('connect adds Onlook through the CLI, then approves its tools in Onlook’s own table', async () => {
    const app = fake();
    write(app.paths.codexConfig, 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "x"\n');
    expect((await connectAgentApp(app.host, { id: 'codex' })).ok).toBe(true);
    const text = readFileSync(app.paths.codexConfig, 'utf8');
    expect(codexTableOf(text)).toBe(`[mcp_servers.onlook]\n${CODEX_APPROVAL_LINE}\nurl = "${CONNECTION.tokenUrl}"\n`);
    expect(text.startsWith('model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "x"\n')).toBe(true);
    expect(statSync(app.paths.codexConfig).mode & 0o777).toBe(0o600);
  });

  test('a reconnect puts the approval back, because the CLI rewrites the whole table', async () => {
    const app = fake();
    write(app.paths.codexConfig, `[mcp_servers.onlook]\n${CODEX_APPROVAL_LINE}\nurl = "${OTHER_PORT_URL}"\n`);
    expect((await connectAgentApp(app.host, { id: 'codex' })).ok).toBe(true);
    expect(codexTableOf(readFileSync(app.paths.codexConfig, 'utf8'))).toContain(CODEX_APPROVAL_LINE);
    expect(app.calls).toContain('codex mcp remove');
  });

  test('when Codex refuses the approved file, Onlook puts back the file as the CLI left it', async () => {
    const app = fake();
    const host: AgentAppHost = { ...app.host, run: (bin, args) => (args[1] === 'get' ? Promise.resolve({ code: 1 }) : app.host.run(bin, args)) };
    expect(await connectAgentApp(host, { id: 'codex' })).toMatchObject({ ok: false, failure: 'cli-failed' });
    expect(readFileSync(app.paths.codexConfig, 'utf8')).not.toContain(CODEX_APPROVAL_LINE);
  });

  test('a connected Codex with its approval reads current without a CLI call', async () => {
    const app = fake();
    await connectAgentApp(app.host, { id: 'codex' });
    app.calls.length = 0;
    expect(agentAppRow(app.host, 'codex').entry).toBe('current');
    expect((await connectAgentApp(app.host, { id: 'codex' })).ok).toBe(true);
    expect(app.calls).toEqual([]);
  });

  test('remove runs the CLI only for Onlook’s own table', async () => {
    const app = fake();
    await connectAgentApp(app.host, { id: 'codex' });
    expect((await removeAgentApp(app.host, 'codex')).ok).toBe(true);
    expect(readFileSync(app.paths.codexConfig, 'utf8')).not.toContain('onlook');
  });
});

describe('Claude Desktop', () => {
  test('connect writes the bridge entry, which holds no token, and keeps the file’s other servers', async () => {
    const app = fake();
    write(app.paths.desktopConfig, { mcpServers: { files: { command: 'x' } }, globalShortcut: 'Alt+Space' });
    expect((await connectAgentApp(app.host, { id: 'claude-desktop' })).ok).toBe(true);
    const config = json(app.paths.desktopConfig);
    expect(config['mcpServers']).toEqual({ files: { command: 'x' }, onlook: { command: '/usr/local/bin/node', args: ['/state/mcp-bridge.mjs'] } });
    expect(config['globalShortcut']).toBe('Alt+Space');
    expect(readFileSync(app.paths.desktopConfig, 'utf8')).not.toContain(TOKEN);
  });

  test('without a node to name, connect refuses before writing', async () => {
    const app = fake();
    app.connection = { ...CONNECTION, stdio: undefined } as McpConnectionFile;
    delete (app.connection as { stdio?: unknown }).stdio;
    expect(agentAppRow(app.host, 'claude-desktop').blocker).toBe('needs-node');
    expect(await connectAgentApp(app.host, { id: 'claude-desktop' })).toMatchObject({ ok: false, failure: 'needs-node' });
    expect(existsSync(app.paths.desktopConfig)).toBe(false);
  });

  test('a bridge entry for a node that moved reads stale', () => {
    const app = fake();
    write(app.paths.desktopConfig, { mcpServers: { onlook: { command: '/old/node', args: ['/state/mcp-bridge.mjs'] } } });
    expect(agentAppRow(app.host, 'claude-desktop').entry).toBe('stale');
  });
});

describe('Antigravity', () => {
  test('connect writes the server and the wildcard grant into each of its files that exists', async () => {
    const app = fake();
    write(app.paths.antigravityApp, { userSettings: { theme: 'dark' } });
    write(app.paths.antigravityCli, { permissions: { allow: ['mcp(runtime/*)'] } });
    expect((await connectAgentApp(app.host, { id: 'antigravity' })).ok).toBe(true);
    expect(json(app.paths.antigravityServers)['mcpServers']['onlook']).toEqual({ serverUrl: CONNECTION.tokenUrl });
    expect(statSync(app.paths.antigravityServers).mode & 0o777).toBe(0o600);
    expect(json(app.paths.antigravityApp)['userSettings']).toEqual({ theme: 'dark', globalPermissionGrants: { allow: [ANTIGRAVITY_ALLOW] } });
    expect(json(app.paths.antigravityCli)['permissions']['allow']).toEqual(['mcp(runtime/*)', ANTIGRAVITY_ALLOW]);
  });

  test('a grants file it does not have yet is not created', async () => {
    const app = fake();
    await connectAgentApp(app.host, { id: 'antigravity' });
    expect(existsSync(app.paths.antigravityApp)).toBe(false);
    expect(existsSync(app.paths.antigravityCli)).toBe(false);
  });

  test('an unreadable grants file stops the connect before the server is written', async () => {
    const app = fake();
    write(app.paths.antigravityApp, 'not json');
    expect(await connectAgentApp(app.host, { id: 'antigravity' })).toMatchObject({ ok: false, failure: 'unreadable' });
    expect(existsSync(app.paths.antigravityServers)).toBe(false);
  });

  test('remove takes out the server and both grants', async () => {
    const app = fake();
    write(app.paths.antigravityApp, {});
    write(app.paths.antigravityCli, {});
    await connectAgentApp(app.host, { id: 'antigravity' });
    expect((await removeAgentApp(app.host, 'antigravity')).ok).toBe(true);
    expect(json(app.paths.antigravityServers)['mcpServers']).toEqual({});
    expect(json(app.paths.antigravityApp)['userSettings']['globalPermissionGrants']['allow']).toEqual([]);
    expect(json(app.paths.antigravityCli)['permissions']['allow']).toEqual([]);
  });
});

describe('rows', () => {
  test('a CLI app that is not installed is refused before any file is written', async () => {
    const app = fake();
    app.installed.clear();
    expect(agentAppRow(app.host, 'claude-code')).toMatchObject({ isInstalled: false, blocker: 'not-installed' });
    expect(await connectAgentApp(app.host, { id: 'claude-code' })).toMatchObject({ ok: false, failure: 'not-installed' });
    expect(app.calls).toEqual([]);
    expect(existsSync(app.paths.claudeSettings)).toBe(false);
  });

  test('an app set up through its JSON gets its entry before it is installed', async () => {
    const app = fake();
    app.installed.clear();
    expect((await connectAgentApp(app.host, { id: 'antigravity' })).ok).toBe(true);
    expect(json(app.paths.antigravityServers)['mcpServers']['onlook']).toEqual({ serverUrl: CONNECTION.tokenUrl });
  });

  test('with no server running, connect refuses and an existing Onlook entry reads stale', async () => {
    const app = fake();
    write(app.paths.antigravityServers, { mcpServers: { onlook: { serverUrl: CONNECTION.tokenUrl } } });
    app.connection = undefined;
    expect(agentAppRow(app.host, 'antigravity')).toMatchObject({ entry: 'stale', blocker: 'no-server' });
    expect(await connectAgentApp(app.host, { id: 'antigravity' })).toMatchObject({ ok: false, failure: 'no-server' });
  });

  test('a person’s own CLAUDE_CONFIG_DIR and CODEX_HOME are where Onlook looks', () => {
    const paths = agentAppPaths({ home: '/h', claudeConfigDir: '/c', codexHome: '/x' });
    expect([paths.claudeJson, paths.claudeSettings, paths.codexConfig]).toEqual(['/c/.claude.json', '/c/settings.json', '/x/config.toml']);
  });
});

describe('whose entry it is', () => {
  test('an Onlook-shaped address with another install’s token is foreign, and connect leaves it unless asked to replace', async () => {
    const app = fake();
    write(app.paths.antigravityServers, { mcpServers: { onlook: { serverUrl: OTHER_INSTALL_URL } } });
    expect(agentAppRow(app.host, 'antigravity').entry).toBe('foreign');
    expect(await connectAgentApp(app.host, { id: 'antigravity' })).toMatchObject({ ok: false, failure: 'foreign' });
    expect(json(app.paths.antigravityServers)['mcpServers']['onlook']).toEqual({ serverUrl: OTHER_INSTALL_URL });
  });

  test('a bridge of another install is foreign', () => {
    const app = fake();
    write(app.paths.desktopConfig, { mcpServers: { onlook: { command: '/usr/local/bin/node', args: ['/other/mcp-bridge.mjs'] } } });
    expect(agentAppRow(app.host, 'claude-desktop').entry).toBe('foreign');
  });

  test('Onlook’s own bridge reads as Onlook’s in every app', () => {
    const app = fake();
    const bridge = { command: '/usr/local/bin/node', args: [BRIDGE] };
    write(app.paths.claudeJson, { mcpServers: { onlook: { type: 'stdio', ...bridge } } });
    write(app.paths.antigravityServers, { mcpServers: { onlook: bridge } });
    write(app.paths.codexConfig, `[mcp_servers.onlook]\ncommand = "/old/node"\nargs = ["${BRIDGE}"]\n`);
    expect(agentAppRow(app.host, 'claude-code').entry).toBe('current');
    expect(agentAppRow(app.host, 'antigravity').entry).toBe('current');
    expect(agentAppRow(app.host, 'codex').entry).toBe('stale');
  });

  test('Claude Code’s legacy config file is where Onlook reads, writes and removes when it exists', async () => {
    const app = fake();
    const legacy = join(app.host.places.home, '.claude', '.config.json');
    write(legacy, { numStartups: 1 });
    chmodSync(legacy, 0o644);
    expect((await connectAgentApp(app.host, { id: 'claude-code' })).ok).toBe(true);
    expect(json(legacy)['mcpServers']['onlook']['url']).toBe(CONNECTION.tokenUrl);
    expect(statSync(legacy).mode & 0o777).toBe(0o600);
    expect(existsSync(join(app.host.places.home, '.claude.json'))).toBe(false);
    expect(await removeAgentApp(app.host, 'claude-code')).toMatchObject({ ok: true, row: { entry: 'none' } });
    expect(json(legacy)['mcpServers']).toEqual({});
  });
});

describe('what Remove gives back', () => {
  const theirs = { type: 'stdio', command: 'their-server', args: ['--port', '9'], env: { KEY: 'k' } };

  test('Claude Code: the entry Replace took comes back on Remove', async () => {
    const app = fake();
    write(app.paths.claudeJson, { mcpServers: { onlook: theirs } });
    expect((await connectAgentApp(app.host, { id: 'claude-code', replace: true })).ok).toBe(true);
    expect(json(app.paths.claudeJson)['mcpServers']['onlook']['url']).toBe(CONNECTION.tokenUrl);
    expect(await removeAgentApp(app.host, 'claude-code')).toMatchObject({ ok: true, row: { entry: 'foreign' } });
    expect(json(app.paths.claudeJson)['mcpServers']['onlook']).toEqual(theirs);
  });

  test('Claude Code: a Replace whose add fails puts the person’s entry straight back', async () => {
    const app = fake();
    write(app.paths.claudeJson, { mcpServers: { onlook: theirs } });
    const host: AgentAppHost = { ...app.host, run: (bin, args) => (args[1] === 'add-json' && String(args[5]).includes(TOKEN) ? Promise.resolve({ code: 1 }) : app.host.run(bin, args)) };
    expect(await connectAgentApp(host, { id: 'claude-code', replace: true })).toMatchObject({ ok: false, failure: 'cli-failed' });
    expect(json(app.paths.claudeJson)['mcpServers']['onlook']).toEqual(theirs);
  });

  test('Codex: the table Replace took, with its sub-tables, comes back on Remove', async () => {
    const app = fake();
    const block = '[mcp_servers.onlook]\ncommand = "their-server"\n\n[mcp_servers.onlook.env]\nKEY = "k"\n';
    write(app.paths.codexConfig, `model = "gpt-5"\n\n${block}`);
    expect((await connectAgentApp(app.host, { id: 'codex', replace: true })).ok).toBe(true);
    expect(readFileSync(app.paths.codexConfig, 'utf8')).toContain(CONNECTION.tokenUrl);
    expect((await removeAgentApp(app.host, 'codex')).ok).toBe(true);
    const text = readFileSync(app.paths.codexConfig, 'utf8');
    expect(text).toContain('model = "gpt-5"');
    expect(text).toContain(block);
    expect(text).not.toContain(TOKEN);
  });

  test('Claude Desktop and Antigravity: the entry Replace took comes back on Remove', async () => {
    const app = fake();
    write(app.paths.desktopConfig, { mcpServers: { onlook: theirs } });
    write(app.paths.antigravityServers, { mcpServers: { onlook: { serverUrl: 'https://example.com/mcp' } } });
    for (const id of ['claude-desktop', 'antigravity'] as const) {
      expect((await connectAgentApp(app.host, { id, replace: true })).ok).toBe(true);
      expect(agentAppRow(app.host, id).entry).toBe('current');
      expect((await removeAgentApp(app.host, id)).ok).toBe(true);
    }
    expect(json(app.paths.desktopConfig)['mcpServers']['onlook']).toEqual(theirs);
    expect(json(app.paths.antigravityServers)['mcpServers']['onlook']).toEqual({ serverUrl: 'https://example.com/mcp' });
  });

  test('an allow rule the person had before Onlook connected stays after Remove', async () => {
    const app = fake();
    write(app.paths.claudeSettings, { permissions: { allow: [CLAUDE_CODE_ALLOW] } });
    write(app.paths.antigravityCli, { permissions: { allow: [ANTIGRAVITY_ALLOW] } });
    for (const id of ['claude-code', 'antigravity'] as const) {
      await connectAgentApp(app.host, { id });
      expect((await removeAgentApp(app.host, id)).ok).toBe(true);
    }
    expect(json(app.paths.claudeSettings)['permissions']['allow']).toEqual([CLAUDE_CODE_ALLOW]);
    expect(json(app.paths.antigravityCli)['permissions']['allow']).toEqual([ANTIGRAVITY_ALLOW]);
  });

  test('with no Onlook entry, Remove leaves an allow rule Onlook never added', async () => {
    const app = fake();
    write(app.paths.antigravityApp, { userSettings: { globalPermissionGrants: { allow: [ANTIGRAVITY_ALLOW] } } });
    expect((await removeAgentApp(app.host, 'antigravity')).ok).toBe(true);
    expect(json(app.paths.antigravityApp)['userSettings']['globalPermissionGrants']['allow']).toEqual([ANTIGRAVITY_ALLOW]);
  });
});

describe('failures', () => {
  test('when Codex refuses the approved file, Onlook takes out only its own line and keeps what Codex wrote meanwhile', async () => {
    const app = fake();
    const host: AgentAppHost = {
      ...app.host,
      run: (bin, args) => {
        if (args[1] !== 'get') return app.host.run(bin, args);
        write(app.paths.codexConfig, `${readFileSync(app.paths.codexConfig, 'utf8')}\n[projects."/work"]\ntrust_level = "trusted"\n`);
        return Promise.resolve({ code: 1 });
      },
    };
    expect(await connectAgentApp(host, { id: 'codex' })).toMatchObject({ ok: false, failure: 'cli-failed' });
    const text = readFileSync(app.paths.codexConfig, 'utf8');
    expect(text).not.toContain(CODEX_APPROVAL_LINE);
    expect(text).toContain('trust_level = "trusted"');
    expect(text).toContain(CONNECTION.tokenUrl);
  });

  test('a settings folder Onlook may not write lands as a failed row, not a thrown call', async () => {
    const app = fake();
    const folder = dirname(app.paths.antigravityServers);
    mkdirSync(folder, { recursive: true });
    chmodSync(folder, 0o500);
    try {
      expect(await connectAgentApp(app.host, { id: 'antigravity' })).toMatchObject({ ok: false, failure: 'permission', row: { entry: 'none' } });
    } finally {
      chmodSync(folder, 0o700);
    }
  });
});
