import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AgentAppId } from '@studio/events';
import {
  agentAppPaths,
  agentAppRow,
  checkAgentApp,
  CLAUDE_CODE_ALLOW,
  CLAUDE_CONNECTORS,
  claudeConnectorLink,
  claudeSignIn,
  CODEX_APPROVAL_LINE,
  codexSignIn,
  connectAgentApp,
  noteClaudeConnectorHeard,
  removeAgentApp,
  signInAgentApp,
  HOSTED_ORIGIN,
  type AgentAppHost,
  type LocalAppId,
} from './agent-apps.js';

const HOSTED = 'https://onlook.example/mcp';
const LOCAL = 'http://127.0.0.1:47820/mcp';
const LOCAL_URL = `http://127.0.0.1:47820/mcp/${'a'.repeat(32)}`;
const OTHER_INSTALL_URL = `http://localhost:5000/mcp/${'b'.repeat(32)}`;
const BRIDGE = { command: '/usr/local/bin/node', args: ['/any/install/state/mcp-bridge.mjs'] };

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
  signIns: string[];
  opened: string[];
  installed: Set<string>;
  /** Apps whose CLI holds a sign-in to the hosted server. */
  signedIn: Set<'claude' | 'codex'>;
  /** Apps whose sign-in command is still running. */
  live: Set<AgentAppId>;
  failing: Set<string>;
  /** CLIs Onlook finds but does not start, as a Codex Store app copy or one that failed to start. */
  unrunnable: Set<'claude' | 'codex'>;
  /** Apps the local server has no approval for. */
  unapproved: Set<LocalAppId>;
  revoked: LocalAppId[];
  expected: LocalAppId[];
  /** How a CLI reads in Connect's command, where it isn't the bare name. */
  shownAs: Partial<Record<'claude' | 'codex', string>>;
}

/** Each CLI does to its own file what the real one does, so a test reads the files, never the calls alone. */
function fake(options: { hostedUrl?: string | undefined; localUrl?: string | undefined; hasTerminal?: boolean | readonly LocalAppId[] } = {}): Fake {
  const home = mkdtempSync(join(tmpdir(), 'agent-apps-'));
  homes.push(home);
  const paths = agentAppPaths({ home });
  const state: Fake = { host: undefined as never, paths, calls: [], signIns: [], opened: [], installed: new Set(['claude', 'codex', 'agy', 'Antigravity.app']), signedIn: new Set(), live: new Set(), failing: new Set(), unrunnable: new Set(), unapproved: new Set(), revoked: [], expected: [], shownAs: {} };
  const claude = (args: readonly string[]): { code: number; out: string } => {
    const file = agentAppPaths({ home }).claudeJson;
    const root = existsSync(file) ? json(file) : {};
    const servers = (root['mcpServers'] ?? {}) as Record<string, unknown>;
    if (args[1] === 'get') return { code: 0, out: `onlook:\n  Status: ${state.signedIn.has('claude') ? '✓ Connected' : '! Needs authentication'}\n` };
    if (args[1] === 'logout') {
      state.signedIn.delete('claude');
      return { code: 0, out: '' };
    }
    if (args[1] === 'add') {
      if (args[6]! in servers) return { code: 1, out: '' };
      servers[args[6]!] = { type: 'http', url: args[7] };
    } else if (args[1] === 'add-json') {
      if (args[4]! in servers) return { code: 1, out: '' };
      servers[args[4]!] = JSON.parse(args[5]!);
    } else if (args[1] === 'remove') {
      if (!(args[4]! in servers)) return { code: 1, out: '' };
      delete servers[args[4]!];
    }
    write(file, { ...root, mcpServers: servers });
    return { code: 0, out: '' };
  };
  const codexText = (): string => (existsSync(paths.codexConfig) ? readFileSync(paths.codexConfig, 'utf8') : '');
  const codex = (args: readonly string[]): { code: number; out: string } => {
    const text = codexText();
    const table = codexTableOf(text);
    if (args[1] === 'list') return { code: 0, out: JSON.stringify(table === undefined ? [] : [{ name: 'onlook', auth_status: state.signedIn.has('codex') ? 'o_auth' : 'not_logged_in' }]) };
    if (args[1] === 'logout') state.signedIn.delete('codex');
    if (args[1] === 'remove') {
      if (table === undefined) return { code: 1, out: '' };
      write(paths.codexConfig, text.replace(table, ''));
      return { code: 0, out: '' };
    }
    const mode = /default_tools_approval_mode = "(\w+)"/.exec(table ?? '')?.[1];
    return { code: table !== undefined && (mode === undefined || ['auto', 'prompt', 'writes', 'approve'].includes(mode)) ? 0 : 1, out: '' };
  };
  state.host = {
    places: { home },
    hostedUrl: 'hostedUrl' in options ? options.hostedUrl : HOSTED,
    localUrl: 'localUrl' in options ? options.localUrl : LOCAL,
    signIns: {
      isApproved: (id) => !state.unapproved.has(id),
      revoke: (id) => {
        state.revoked.push(id);
        state.unapproved.add(id);
      },
      expectConnect: (id) => {
        state.expected.push(id);
      },
    },
    hasTerminal: (id) => (typeof options.hasTerminal === 'object' ? options.hasTerminal.includes(id) : (options.hasTerminal ?? true)),
    find: (bin) => (state.installed.has(bin) ? `/bin/${bin}` : undefined),
    canRun: (bin) => state.installed.has(bin) && !state.unrunnable.has(bin),
    hasApp: (bundle) => state.installed.has(bundle),
    shownCommand: (bin, args) => [state.shownAs[bin] ?? bin, ...args],
    records: join(home, '.onlook-records'),
    run: (bin, args) => {
      state.calls.push([bin, ...args.slice(0, 2)].join(' '));
      if (state.failing.has(bin)) return Promise.resolve({ code: 1, out: '' });
      return Promise.resolve(bin === 'claude' ? claude(args) : codex(args));
    },
    startSignIn: (id, bin, args, { answers }) => {
      state.signIns.push(`${id}: ${[bin, ...args].join(' ')}${answers ? ' (answered)' : ''}`);
      if (state.failing.has(bin)) return { exited: Promise.resolve(1) };
      state.live.add(id);
      if (bin === 'codex' && args[1] === 'add') {
        const text = codexText();
        const table = codexTableOf(text);
        write(paths.codexConfig, `${table === undefined ? text : text.replace(table, '')}[mcp_servers.onlook]\nurl = "${args[4]!}"\n`);
      }
      return { exited: new Promise<number>(() => {}) };
    },
    stopSignIn: (id) => {
      state.live.delete(id);
    },
    isSigningIn: (id) => state.live.has(id),
    open: (target) => {
      state.opened.push(target);
      return Promise.resolve(!state.failing.has('open'));
    },
    wait: () => Promise.resolve(),
  };
  return state;
}

describe('Claude Code', () => {
  test.each(['project', 'local'])('an older %s entry stops Connect before it changes settings or starts sign-in', async (scope) => {
    const app = fake();
    const project = join(app.host.places.home, 'sample-project');
    const older = { mcpServers: { onlook: { type: 'http', url: LOCAL_URL } } };
    const config = scope === 'local' ? { projects: { [project]: older } } : { projects: { [project]: {} } };
    const shared = join(project, '.mcp.json');
    mkdirSync(project);
    write(app.paths.claudeJson, config);
    if (scope === 'project') write(shared, older);

    expect(await connectAgentApp(app.host, { id: 'claude-code' })).toMatchObject({ ok: false, failure: 'scope-conflict', row: { scopeConflictFolder: '~/sample-project' } });
    expect(json(app.paths.claudeJson)).toEqual(config);
    if (scope === 'project') expect(json(shared)).toEqual(older);
    expect(existsSync(app.paths.claudeSettings)).toBe(false);
    expect([...app.calls, ...app.signIns]).toEqual([]);

    if (scope === 'project') rmSync(shared);
    else write(app.paths.claudeJson, { projects: { [project]: {} } });
    expect(await connectAgentApp(app.host, { id: 'claude-code' })).toMatchObject({ ok: true, row: { entry: 'current' } });
  });

  test('a current local entry takes precedence over an older project entry', async () => {
    const app = fake();
    const project = join(app.host.places.home, 'sample-project');
    write(app.paths.claudeJson, { projects: { [project]: { mcpServers: { onlook: { type: 'http', url: LOCAL } } } } });
    write(join(project, '.mcp.json'), { mcpServers: { onlook: { type: 'http', url: LOCAL_URL } } });
    expect(await connectAgentApp(app.host, { id: 'claude-code' })).toMatchObject({ ok: true });
  });

  test('an older local entry for a deleted project does not stop Connect', async () => {
    const app = fake();
    const project = join(app.host.places.home, 'deleted-project');
    write(app.paths.claudeJson, { projects: { [project]: { mcpServers: { onlook: { type: 'http', url: LOCAL_URL } } } } });
    expect(await connectAgentApp(app.host, { id: 'claude-code' })).toMatchObject({ ok: true });
  });

  test('connect adds the local server’s plain address through the CLI and its allow rule, keeping the person’s other rules, then starts a sign-in Onlook answers', async () => {
    const app = fake();
    write(app.paths.claudeSettings, { permissions: { allow: ['Bash(ls:*)'] }, theme: 'dark' });
    expect(await connectAgentApp(app.host, { id: 'claude-code' })).toMatchObject({ ok: true, row: { entry: 'current' } });
    expect(json(app.paths.claudeJson)['mcpServers']['onlook']).toEqual({ type: 'http', url: LOCAL });
    expect(json(app.paths.claudeSettings)).toEqual({ permissions: { allow: ['Bash(ls:*)', CLAUDE_CODE_ALLOW] }, theme: 'dark' });
    expect(app.signIns).toEqual(['claude-code: claude mcp login onlook --no-browser (answered)']);
    expect(app.expected).toEqual([]);
  });

  test('a second connect of a signed-in app changes nothing, calls no CLI and starts no sign-in', async () => {
    const app = fake();
    await connectAgentApp(app.host, { id: 'claude-code' });
    const before = readFileSync(app.paths.claudeSettings, 'utf8');
    app.calls.length = 0;
    app.signIns.length = 0;
    expect((await connectAgentApp(app.host, { id: 'claude-code' })).ok).toBe(true);
    expect([...app.calls, ...app.signIns]).toEqual([]);
    expect(readFileSync(app.paths.claudeSettings, 'utf8')).toBe(before);
  });

  test('an entry for a token address, another install, or the hosted server reads stale and connect quietly replaces it with the plain local one', async () => {
    for (const url of [LOCAL_URL, OTHER_INSTALL_URL, 'http://localhost:5000/mcp', HOSTED, `${HOSTED_ORIGIN}/mcp`]) {
      for (const hostedUrl of [HOSTED, undefined]) {
        if (url === HOSTED && hostedUrl === undefined) continue;
        const app = fake({ hostedUrl });
        write(app.paths.claudeJson, { mcpServers: { onlook: { type: 'http', url } } });
        expect(agentAppRow(app.host, 'claude-code').entry).toBe('stale');
        expect((await connectAgentApp(app.host, { id: 'claude-code' })).ok).toBe(true);
        expect(json(app.paths.claudeJson)['mcpServers']['onlook']['url']).toBe(LOCAL);
      }
    }
  });

  test('with the cloud off it still connects, and with the local server down it reads no-server whatever the cloud says', async () => {
    const off = fake({ hostedUrl: undefined });
    expect(agentAppRow(off.host, 'claude-code').blocker).toBeUndefined();
    expect((await connectAgentApp(off.host, { id: 'claude-code' })).ok).toBe(true);
    const down = fake({ localUrl: undefined });
    expect(agentAppRow(down.host, 'claude-code').blocker).toBe('no-server');
    expect(await connectAgentApp(down.host, { id: 'claude-code' })).toMatchObject({ ok: false, failure: 'no-server' });
    expect(down.calls).toEqual([]);
  });

  test('a current entry Onlook no longer approves gets a new sign-in on connect, and reads signed out without asking the CLI', async () => {
    const app = fake();
    await connectAgentApp(app.host, { id: 'claude-code' });
    app.live.clear();
    app.signedIn.add('claude');
    app.unapproved.add('claude-code');
    app.calls.length = 0;
    expect(await checkAgentApp(app.host, 'claude-code')).toBe('signed-out');
    expect(app.calls).toEqual([]);
    app.signIns.length = 0;
    expect((await connectAgentApp(app.host, { id: 'claude-code' })).ok).toBe(true);
    expect(app.signIns).toEqual(['claude-code: claude mcp login onlook --no-browser (answered)']);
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
    expect([...app.calls, ...app.signIns]).toEqual([]);
    expect(readFileSync(app.paths.claudeSettings, 'utf8')).toBe('{ "permissions": ');
  });

  test('the check is Claude Code’s own status line, once its sign-in has stopped running', async () => {
    const app = fake();
    await connectAgentApp(app.host, { id: 'claude-code' });
    app.calls.length = 0;
    expect(await checkAgentApp(app.host, 'claude-code')).toBe('pending');
    expect(app.calls).toEqual([]);
    app.live.clear();
    expect(await checkAgentApp(app.host, 'claude-code')).toBe('signed-out');
    app.signedIn.add('claude');
    expect(await checkAgentApp(app.host, 'claude-code')).toBe('signed-in');
  });

  test('remove signs Claude Code out, then takes out Onlook’s entry and rule and nothing else', async () => {
    const app = fake();
    write(app.paths.claudeSettings, { permissions: { allow: ['Bash(ls:*)'] } });
    await connectAgentApp(app.host, { id: 'claude-code' });
    app.signedIn.add('claude');
    app.calls.length = 0;
    expect(await removeAgentApp(app.host, 'claude-code')).toMatchObject({ ok: true, row: { entry: 'none' } });
    expect(app.calls).toEqual(['claude mcp get', 'claude mcp logout', 'claude mcp remove']);
    expect(app.signedIn.has('claude')).toBe(false);
    expect(app.revoked).toEqual(['claude-code']);
    expect(json(app.paths.claudeSettings)).toEqual({ permissions: { allow: ['Bash(ls:*)'] } });
  });

  test('remove signs Claude Code out only when its check says it is signed in', async () => {
    for (const status of ['! Needs authentication', '✗ Failed to connect']) {
      const app = fake();
      await connectAgentApp(app.host, { id: 'claude-code' });
      const host: AgentAppHost = { ...app.host, run: (bin, args) => (args[1] === 'get' ? Promise.resolve({ code: 0, out: `onlook:\n  Status: ${status}\n` }) : app.host.run(bin, args)) };
      app.calls.length = 0;
      expect((await removeAgentApp(host, 'claude-code')).ok).toBe(true);
      expect(app.calls).toEqual(['claude mcp remove']);
    }
  });

  test('a settings file that no longer parses stops the remove before any CLI runs', async () => {
    const app = fake();
    await connectAgentApp(app.host, { id: 'claude-code' });
    write(app.paths.claudeSettings, '{ "permissions": ');
    app.calls.length = 0;
    expect(await removeAgentApp(app.host, 'claude-code')).toMatchObject({ ok: false, failure: 'unreadable', row: { entry: 'current' } });
    expect(app.calls).toEqual([]);
  });

  test('where no terminal can run its sign-in, connect starts none and the row offers none', async () => {
    const app = fake({ hasTerminal: false });
    expect((await connectAgentApp(app.host, { id: 'claude-code' })).ok).toBe(true);
    expect(app.signIns).toEqual([]);
    expect(agentAppRow(app.host, 'claude-code').canSignIn).toBe(false);
    expect(await signInAgentApp(app.host, 'claude-code')).toMatchObject({ ok: false });
    expect(app.signIns).toEqual([]);
  });

  test('remove of an old local entry has no sign-in to undo', async () => {
    const app = fake();
    write(app.paths.claudeJson, { mcpServers: { onlook: { type: 'http', url: LOCAL_URL } } });
    expect((await removeAgentApp(app.host, 'claude-code')).ok).toBe(true);
    expect(app.calls).toEqual(['claude mcp remove']);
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
  test('connect adds the plain local address with the CLI’s own add, whose browser sign-in Onlook approves, then approves its tools in Onlook’s own table', async () => {
    const app = fake();
    write(app.paths.codexConfig, 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "x"\n');
    expect((await connectAgentApp(app.host, { id: 'codex' })).ok).toBe(true);
    const text = readFileSync(app.paths.codexConfig, 'utf8');
    expect(codexTableOf(text)).toBe(`[mcp_servers.onlook]\n${CODEX_APPROVAL_LINE}\nurl = "${LOCAL}"\n`);
    expect(text.startsWith('model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "x"\n')).toBe(true);
    expect(app.signIns).toEqual([`codex: codex mcp add onlook --url ${LOCAL}`]);
    expect(app.expected).toEqual(['codex']);
  });

  test('an add that ends before it writes the entry fails the connect and puts back the table it replaced', async () => {
    const app = fake();
    const theirs = '[mcp_servers.onlook]\ncommand = "their-server"\n';
    write(app.paths.codexConfig, theirs);
    const host: AgentAppHost = { ...app.host, startSignIn: () => ({ exited: Promise.resolve(1) }) };
    expect(await connectAgentApp(host, { id: 'codex', replace: true })).toMatchObject({ ok: false, failure: 'cli-failed' });
    expect(readFileSync(app.paths.codexConfig, 'utf8')).toContain('command = "their-server"');
  });

  test('a reconnect from an old local entry puts the approval back, because the CLI rewrites the whole table', async () => {
    const app = fake();
    write(app.paths.codexConfig, `[mcp_servers.onlook]\n${CODEX_APPROVAL_LINE}\nurl = "${LOCAL_URL}"\n`);
    expect(agentAppRow(app.host, 'codex').entry).toBe('stale');
    expect((await connectAgentApp(app.host, { id: 'codex' })).ok).toBe(true);
    expect(codexTableOf(readFileSync(app.paths.codexConfig, 'utf8'))).toContain(CODEX_APPROVAL_LINE);
    expect(app.calls).toContain('codex mcp remove');
  });

  test('when Codex refuses the approved file, Onlook puts back the file as the CLI left it', async () => {
    const app = fake();
    const host: AgentAppHost = { ...app.host, run: (bin, args) => (args[1] === 'get' ? Promise.resolve({ code: 1, out: '' }) : app.host.run(bin, args)) };
    expect(await connectAgentApp(host, { id: 'codex' })).toMatchObject({ ok: false, failure: 'cli-failed' });
    expect(readFileSync(app.paths.codexConfig, 'utf8')).not.toContain(CODEX_APPROVAL_LINE);
  });

  test('where Onlook can’t run Codex, connect writes the entry Codex’s own add writes, approves its tools and runs no CLI', async () => {
    const app = fake();
    app.unrunnable.add('codex');
    write(app.paths.codexConfig, `model = "gpt-5"\n\n[mcp_servers.onlook]\nurl = "${LOCAL_URL}"\n\n[mcp_servers.onlook.http_headers]\nX = "1"\n\n[mcp_servers.other]\ncommand = "x"\n`);
    expect(await connectAgentApp(app.host, { id: 'codex' })).toMatchObject({ ok: true, row: { entry: 'current', canSignIn: false, connects: { files: ['~/.codex/config.toml'] } } });
    const text = readFileSync(app.paths.codexConfig, 'utf8');
    expect(codexTableOf(text)).toBe(`[mcp_servers.onlook]\n${CODEX_APPROVAL_LINE}\nurl = "${LOCAL}"\n`);
    expect(text).toContain('[mcp_servers.other]\ncommand = "x"');
    expect(text).not.toContain('http_headers');
    expect([...app.calls, ...app.signIns]).toEqual([]);
    expect(app.expected).toEqual(['codex']);
  });

  test('a Codex that fails to start during connect gets the entry written by Onlook instead', async () => {
    const app = fake();
    const host: AgentAppHost = {
      ...app.host,
      startSignIn: () => {
        app.unrunnable.add('codex');
        return { exited: Promise.resolve(127) };
      },
    };
    expect((await connectAgentApp(host, { id: 'codex' })).ok).toBe(true);
    expect(codexTableOf(readFileSync(app.paths.codexConfig, 'utf8'))).toBe(`[mcp_servers.onlook]\n${CODEX_APPROVAL_LINE}\nurl = "${LOCAL}"\n`);
  });

  test('a Codex that fails to start leaves an `onlook` entry written in another form as it was', async () => {
    const app = fake();
    app.unrunnable.add('codex');
    const kept = `[mcp_servers]\nonlook = { url = "${LOCAL}" }\n`;
    mkdirSync(dirname(app.paths.codexConfig), { recursive: true });
    writeFileSync(app.paths.codexConfig, kept);
    expect((await connectAgentApp(app.host, { id: 'codex' })).ok).toBe(false);
    expect(readFileSync(app.paths.codexConfig, 'utf8')).toBe(kept);
  });

  test('where Onlook can’t run Codex, remove leaves alone an `onlook` table split around another server', async () => {
    const app = fake();
    app.unrunnable.add('codex');
    const kept = `[mcp_servers.onlook]\nurl = "${LOCAL}"\n\n[mcp_servers.other]\ncommand = "x"\n\n[mcp_servers.onlook.tools.read]\napproval_mode = "approve"\n`;
    mkdirSync(dirname(app.paths.codexConfig), { recursive: true });
    writeFileSync(app.paths.codexConfig, kept);
    expect((await removeAgentApp(app.host, 'codex')).ok).toBe(false);
    expect(readFileSync(app.paths.codexConfig, 'utf8')).toBe(kept);
  });

  test('where Onlook can’t run Codex, remove keeps the comment above the next server', async () => {
    const app = fake();
    app.unrunnable.add('codex');
    mkdirSync(dirname(app.paths.codexConfig), { recursive: true });
    writeFileSync(app.paths.codexConfig, `[mcp_servers.onlook]\nurl = "${LOCAL}"\n\n# my other server\n[mcp_servers.other]\ncommand = "x"\n`);
    expect((await removeAgentApp(app.host, 'codex')).ok).toBe(true);
    expect(readFileSync(app.paths.codexConfig, 'utf8')).toBe('# my other server\n[mcp_servers.other]\ncommand = "x"\n');
  });

  test('a Codex that fails to start on the first call of a press still signs in and removes in that press', async () => {
    for (const press of ['sign in', 'remove'] as const) {
      const app = fake();
      await connectAgentApp(app.host, { id: 'codex' });
      app.calls.length = 0;
      app.signIns.length = 0;
      app.expected.length = 0;
      const host: AgentAppHost = {
        ...app.host,
        run: (bin, args) => {
          app.calls.push([bin, ...args.slice(0, 2)].join(' '));
          app.unrunnable.add('codex');
          return Promise.resolve({ code: 127, out: '' });
        },
      };
      if (press === 'sign in') {
        expect((await signInAgentApp(host, 'codex')).ok).toBe(true);
        expect(app.signIns).toEqual([]);
        expect(app.expected).toEqual(['codex']);
      } else {
        expect((await removeAgentApp(host, 'codex')).ok).toBe(true);
        expect(readFileSync(app.paths.codexConfig, 'utf8')).not.toContain('onlook');
      }
      expect(app.calls).toEqual(['codex mcp logout']);
    }
  });

  test('where Onlook can’t run Codex, its approval of Codex is the sign-in, and remove takes out the table without a CLI', async () => {
    const app = fake();
    app.unrunnable.add('codex');
    await connectAgentApp(app.host, { id: 'codex' });
    expect(await checkAgentApp(app.host, 'codex')).toBe('signed-in');
    app.unapproved.add('codex');
    expect(await checkAgentApp(app.host, 'codex')).toBe('signed-out');
    expect((await removeAgentApp(app.host, 'codex')).ok).toBe(true);
    expect(readFileSync(app.paths.codexConfig, 'utf8')).not.toContain('onlook');
    expect(app.calls).toEqual([]);
  });

  test('a connected Codex with its approval reads current without a CLI call', async () => {
    const app = fake();
    await connectAgentApp(app.host, { id: 'codex' });
    app.calls.length = 0;
    app.signIns.length = 0;
    expect(agentAppRow(app.host, 'codex').entry).toBe('current');
    expect((await connectAgentApp(app.host, { id: 'codex' })).ok).toBe(true);
    expect([...app.calls, ...app.signIns]).toEqual([]);
  });

  test('sign-in runs Codex’s own login with no browser, answered by Onlook with no approval left open; with no terminal Onlook can hold, its one browser tab is approved instead', async () => {
    for (const hasTerminal of [true, false]) {
      const app = fake({ hasTerminal });
      await connectAgentApp(app.host, { id: 'codex' });
      app.signIns.length = 0;
      app.expected.length = 0;
      app.calls.length = 0;
      expect((await signInAgentApp(app.host, 'codex')).ok).toBe(true);
      expect(app.calls).toEqual(['codex mcp logout']);
      expect(app.signIns).toEqual([hasTerminal ? 'codex: codex mcp login onlook --no-browser (answered)' : 'codex: codex mcp login onlook']);
      expect(app.expected).toEqual(hasTerminal ? [] : ['codex']);
    }
  });

  test('where a terminal can run only Claude Code’s sign-in, Connect signs Claude Code in and Codex keeps its browser sign-in', async () => {
    const app = fake({ hasTerminal: ['claude-code'] });
    expect(agentAppRow(app.host, 'claude-code')).toMatchObject({ connects: { after: 'signs-in' } });
    expect(agentAppRow(app.host, 'claude-code').canSignIn).toBeUndefined();
    expect((await connectAgentApp(app.host, { id: 'claude-code' })).ok).toBe(true);
    expect(app.signIns).toEqual(['claude-code: claude mcp login onlook --no-browser (answered)']);
    await connectAgentApp(app.host, { id: 'codex' });
    app.signIns.length = 0;
    app.expected.length = 0;
    expect((await signInAgentApp(app.host, 'codex')).ok).toBe(true);
    expect(app.signIns).toEqual(['codex: codex mcp login onlook']);
    expect(app.expected).toEqual(['codex']);
  });

  test('remove signs Codex out of every store whatever its check says, since an older sign-in in the Keychain reads as signed out', async () => {
    for (const signedIn of [true, false]) {
      const app = fake();
      await connectAgentApp(app.host, { id: 'codex' });
      if (signedIn) app.signedIn.add('codex');
      app.calls.length = 0;
      expect((await removeAgentApp(app.host, 'codex')).ok).toBe(true);
      expect(app.calls).toEqual(['codex mcp logout', 'codex mcp remove']);
      expect(app.signedIn.has('codex')).toBe(false);
      expect(readFileSync(app.paths.codexConfig, 'utf8')).not.toContain('onlook');
      expect(app.revoked).toEqual(['codex']);
    }
  });

  test('a Codex logout that fails still takes the entry out', async () => {
    const app = fake();
    await connectAgentApp(app.host, { id: 'codex' });
    app.signedIn.add('codex');
    const host: AgentAppHost = { ...app.host, run: (bin, args) => (args[1] === 'logout' ? Promise.resolve({ code: 1, out: '' }) : app.host.run(bin, args)) };
    expect(await removeAgentApp(host, 'codex')).toMatchObject({ ok: true, row: { entry: 'none' } });
    expect(readFileSync(app.paths.codexConfig, 'utf8')).not.toContain('onlook');
  });

  test('a Codex sign-in whose logout fails still signs in', async () => {
    const app = fake();
    await connectAgentApp(app.host, { id: 'codex' });
    app.signIns.length = 0;
    const host: AgentAppHost = { ...app.host, run: (bin, args) => (args[1] === 'logout' ? Promise.resolve({ code: 1, out: '' }) : app.host.run(bin, args)) };
    expect((await signInAgentApp(host, 'codex')).ok).toBe(true);
    expect(app.signIns).toEqual(['codex: codex mcp login onlook --no-browser (answered)']);
  });

  test('while its add is still waiting on the browser, Codex reads as signing in', async () => {
    const app = fake();
    await connectAgentApp(app.host, { id: 'codex' });
    expect(await checkAgentApp(app.host, 'codex')).toBe('pending');
  });
});

describe('Claude chat', () => {
  test('connect opens Claude’s add-connector page for the hosted server and reads set up but not signed in until a hosted call arrives', async () => {
    const app = fake();
    expect(await connectAgentApp(app.host, { id: 'claude-desktop' })).toMatchObject({ ok: true, row: { entry: 'current' } });
    expect(app.opened).toEqual([claudeConnectorLink(HOSTED)]);
    expect(new URL(claudeConnectorLink(HOSTED)).searchParams.get('connectorUrl')).toBe(HOSTED);
    expect(await checkAgentApp(app.host, 'claude-desktop')).toBe('signed-out');
    noteClaudeConnectorHeard(app.host, HOSTED);
    expect(await checkAgentApp(app.host, 'claude-desktop')).toBe('signed-in');
  });

  test('once Onlook has asked for the connector, connect and sign in open the connectors list, never a second add', async () => {
    const app = fake();
    await connectAgentApp(app.host, { id: 'claude-desktop' });
    app.opened.length = 0;
    expect((await connectAgentApp(app.host, { id: 'claude-desktop' })).ok).toBe(true);
    expect((await signInAgentApp(app.host, 'claude-desktop')).ok).toBe(true);
    expect(app.opened).toEqual([CLAUDE_CONNECTORS, CLAUDE_CONNECTORS]);
  });

  test('a connector asked for at another address reads out of date, and reconnect asks for the current one', async () => {
    const app = fake();
    write(join(app.host.records, 'claude-desktop.json'), { connector: 'heard', connectorUrl: 'https://older.example/mcp' });
    expect(agentAppRow(app.host, 'claude-desktop').entry).toBe('stale');
    expect(await checkAgentApp(app.host, 'claude-desktop')).toBe('signed-out');
    expect(await connectAgentApp(app.host, { id: 'claude-desktop' })).toMatchObject({ ok: true, row: { entry: 'current' } });
    expect(app.opened).toEqual([claudeConnectorLink(HOSTED)]);
    expect(await checkAgentApp(app.host, 'claude-desktop')).toBe('signed-out');
  });

  test('a connector recorded before the address was kept reads as the current one', () => {
    const app = fake();
    write(join(app.host.records, 'claude-desktop.json'), { connector: 'added' });
    expect(agentAppRow(app.host, 'claude-desktop').entry).toBe('current');
  });

  test('a hosted call heard at a new address moves the connector there', async () => {
    const app = fake();
    write(join(app.host.records, 'claude-desktop.json'), { connector: 'heard', connectorUrl: 'https://older.example/mcp' });
    noteClaudeConnectorHeard(app.host, HOSTED);
    expect(agentAppRow(app.host, 'claude-desktop').entry).toBe('current');
    expect(await checkAgentApp(app.host, 'claude-desktop')).toBe('signed-in');
  });

  test('remove with nothing recorded on this computer still opens Claude’s connectors page', async () => {
    const app = fake();
    expect(await removeAgentApp(app.host, 'claude-desktop')).toMatchObject({ ok: true, row: { entry: 'none' } });
    expect(app.opened).toEqual([CLAUDE_CONNECTORS]);
  });

  test('remove right after a revoke opens Claude’s connectors page, even with only the old desktop bridge here', async () => {
    const app = fake();
    write(app.paths.desktopConfig, { mcpServers: { onlook: BRIDGE } });
    expect(await removeAgentApp(app.host, 'claude-desktop', { wasRevoked: true })).toMatchObject({ ok: true, row: { entry: 'none' } });
    expect(app.opened).toEqual([CLAUDE_CONNECTORS]);
  });

  test('remove of only the old desktop bridge opens no Claude page', async () => {
    const app = fake();
    write(app.paths.desktopConfig, { mcpServers: { onlook: BRIDGE } });
    expect(await removeAgentApp(app.host, 'claude-desktop')).toMatchObject({ ok: true, row: { entry: 'none' } });
    expect(app.opened).toEqual([]);
  });

  test('connect takes the old bridge out of Claude’s desktop file and keeps its other servers', async () => {
    const app = fake();
    write(app.paths.desktopConfig, { mcpServers: { files: { command: 'x' }, onlook: BRIDGE }, globalShortcut: 'Alt+Space' });
    expect(agentAppRow(app.host, 'claude-desktop').entry).toBe('stale');
    expect((await connectAgentApp(app.host, { id: 'claude-desktop' })).ok).toBe(true);
    expect(json(app.paths.desktopConfig)).toEqual({ mcpServers: { files: { command: 'x' } }, globalShortcut: 'Alt+Space' });
  });

  test('a desktop file that does not parse is left as it is and does not stop the connect', async () => {
    const app = fake();
    write(app.paths.desktopConfig, '{ "mcpServers": ');
    expect((await connectAgentApp(app.host, { id: 'claude-desktop' })).ok).toBe(true);
    expect(readFileSync(app.paths.desktopConfig, 'utf8')).toBe('{ "mcpServers": ');
  });

  test('a browser that did not open records nothing', async () => {
    const app = fake();
    app.failing.add('open');
    expect(await connectAgentApp(app.host, { id: 'claude-desktop' })).toMatchObject({ ok: false, failure: 'not-kept', row: { entry: 'none' } });
  });

  test('remove forgets the connector and opens Claude’s connectors page, where the person takes it out', async () => {
    const app = fake();
    await connectAgentApp(app.host, { id: 'claude-desktop' });
    noteClaudeConnectorHeard(app.host, HOSTED);
    app.opened.length = 0;
    expect(await removeAgentApp(app.host, 'claude-desktop')).toMatchObject({ ok: true, row: { entry: 'none' } });
    expect(app.opened).toEqual([CLAUDE_CONNECTORS]);
  });
});

const ANTIGRAVITY_ALLOW = 'mcp(onlook/*)';

/** What an earlier build's Connect left behind: the hosted server in Antigravity's list, and the allow rule in each grants file it found. */
function setUpAntigravityEarlier(app: Fake, options: { grants?: readonly ('app' | 'cli')[]; replaced?: unknown } = {}): void {
  const servers = existsSync(app.paths.antigravityServers) ? json(app.paths.antigravityServers) : {};
  write(app.paths.antigravityServers, { ...servers, mcpServers: { ...servers['mcpServers'], onlook: { serverUrl: HOSTED } } });
  const rules = (options.grants ?? []).map((which) => {
    const path = which === 'app' ? app.paths.antigravityApp : app.paths.antigravityCli;
    const at = which === 'app' ? ['userSettings', 'globalPermissionGrants', 'allow'] : ['permissions', 'allow'];
    write(path, at.reduceRight<unknown>((inner, key) => ({ [key]: inner }), [ANTIGRAVITY_ALLOW]));
    return { path, at, item: ANTIGRAVITY_ALLOW };
  });
  write(join(app.host.records, 'antigravity.json'), { ...(rules.length === 0 ? {} : { rules }), ...(options.replaced === undefined ? {} : { replaced: { json: options.replaced } }) });
}

describe('Antigravity, set up by an earlier build', () => {
  test('Connect is refused and writes nothing, and its row says it can only be removed', async () => {
    const app = fake();
    expect(await connectAgentApp(app.host, { id: 'antigravity' })).toMatchObject({ ok: false, row: { entry: 'none', canConnect: false } });
    expect(existsSync(app.paths.antigravityServers)).toBe(false);
    expect(agentAppRow(app.host, 'antigravity').connects).toBeUndefined();
  });

  test('a sign-in in either the app’s store or the CLI’s counts, and one it can no longer use does not', async () => {
    const [appStore, cliStore] = fake().paths.antigravityTokens;
    for (const [store, token, answer] of [
      [appStore, { refresh_token: 'r' }, 'signed-in'],
      [cliStore, { access_token: 'a', expiry: '2099-01-01T00:00:00Z' }, 'signed-in'],
      [appStore, { access_token: 'a', expiry: '2000-01-01T00:00:00Z' }, 'signed-out'],
    ] as const) {
      const app = fake();
      setUpAntigravityEarlier(app);
      const path = store === appStore ? app.paths.antigravityTokens[0]! : app.paths.antigravityTokens[1]!;
      write(path, { [HOSTED]: { token } });
      expect(await checkAgentApp(app.host, 'antigravity')).toBe(answer);
    }
  });

  test('remove takes out the server, the allow rules it added and the hosted server’s sign-in from both stores, keeping other servers’ sign-ins', async () => {
    const app = fake();
    setUpAntigravityEarlier(app, { grants: ['app', 'cli'] });
    expect(agentAppRow(app.host, 'antigravity').entry).toBe('current');
    const [appStore, cliStore] = app.paths.antigravityTokens;
    write(appStore!, { [HOSTED]: { token: { refresh_token: 'r' } }, 'https://other.example/mcp': { token: { refresh_token: 'o' } } });
    write(cliStore!, { [HOSTED]: { token: { refresh_token: 'r' } } });
    expect((await removeAgentApp(app.host, 'antigravity')).ok).toBe(true);
    expect(json(app.paths.antigravityServers)['mcpServers']).toEqual({});
    expect(json(app.paths.antigravityApp)['userSettings']['globalPermissionGrants']['allow']).toEqual([]);
    expect(json(app.paths.antigravityCli)['permissions']['allow']).toEqual([]);
    expect(json(appStore!)).toEqual({ 'https://other.example/mcp': { token: { refresh_token: 'o' } } });
    expect(json(cliStore!)).toEqual({});
  });

  test('the entry an earlier Replace took comes back on Remove', async () => {
    const app = fake();
    setUpAntigravityEarlier(app, { replaced: { serverUrl: 'https://example.com/mcp' } });
    expect((await removeAgentApp(app.host, 'antigravity')).ok).toBe(true);
    expect(json(app.paths.antigravityServers)['mcpServers']['onlook']).toEqual({ serverUrl: 'https://example.com/mcp' });
  });

  test('a sign-in store that does not parse stops the remove before anything is taken out', async () => {
    const app = fake();
    setUpAntigravityEarlier(app, { grants: ['cli'] });
    write(app.paths.antigravityTokens[0]!, 'not json');
    const record = join(app.host.records, 'antigravity.json');
    const before = [app.paths.antigravityServers, app.paths.antigravityCli, record].map((path) => readFileSync(path, 'utf8'));
    expect(await removeAgentApp(app.host, 'antigravity')).toMatchObject({ ok: false, failure: 'unreadable' });
    expect([app.paths.antigravityServers, app.paths.antigravityCli, record].map((path) => readFileSync(path, 'utf8'))).toEqual(before);
  });

  test('an older hosted entry reads stale and comes out, with or without the app installed', async () => {
    const app = fake();
    write(app.paths.antigravityServers, { mcpServers: { onlook: { serverUrl: 'https://mcp.onlook.com/mcp' } } });
    app.installed.clear();
    expect(agentAppRow(app.host, 'antigravity')).toMatchObject({ entry: 'stale', isInstalled: false });
    expect((await removeAgentApp(app.host, 'antigravity')).ok).toBe(true);
    expect(json(app.paths.antigravityServers)['mcpServers']).toEqual({});
  });

  test('a local entry, which only Manual setup writes, is the person’s own and Remove leaves it', async () => {
    const app = fake();
    for (const local of [LOCAL_URL, 'http://127.0.0.1:47820/mcp']) {
      write(app.paths.antigravityServers, { mcpServers: { onlook: { serverUrl: local } } });
      expect(agentAppRow(app.host, 'antigravity').entry).toBe('foreign');
      expect((await removeAgentApp(app.host, 'antigravity')).ok).toBe(true);
      expect(json(app.paths.antigravityServers)['mcpServers']['onlook']).toEqual({ serverUrl: local });
    }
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

  test('an app uninstalled after it was connected says whether Remove can still take Onlook out', async () => {
    const app = fake();
    for (const id of ['claude-code', 'codex'] as const) expect((await connectAgentApp(app.host, { id })).ok).toBe(true);
    app.installed.clear();
    for (const id of ['claude-code', 'codex'] as const) {
      expect(agentAppRow(app.host, id)).toMatchObject({ entry: 'current', canRemove: false });
      expect(await removeAgentApp(app.host, id)).toMatchObject({ ok: false, failure: 'not-installed' });
    }
  });

  test('Claude chat lives in the person’s Claude account, so it connects without the Claude app', async () => {
    const app = fake();
    app.installed.clear();
    expect(agentAppRow(app.host, 'claude-desktop')).toMatchObject({ isInstalled: true });
    expect(await connectAgentApp(app.host, { id: 'claude-desktop' })).toMatchObject({ ok: true, row: { entry: 'current' } });
    expect(app.opened).toEqual([claudeConnectorLink(HOSTED)]);
  });

  test('while hosted MCP is off, Claude chat writes nothing, opens nothing and reads signed in for nothing', async () => {
    const app = fake({ hostedUrl: undefined });
    expect(agentAppRow(app.host, 'claude-desktop')).toMatchObject({ blocker: 'no-server' });
    expect(await connectAgentApp(app.host, { id: 'claude-desktop' })).toMatchObject({ ok: false, failure: 'no-server' });
    expect(await checkAgentApp(app.host, 'claude-desktop')).toBe('signed-out');
    expect([...app.calls, ...app.signIns]).toEqual([]);
    expect(app.opened).toEqual([]);
  });

  test('a row carries the command Connect runs and the settings file it changes besides, as the app’s own CLI would be typed', async () => {
    const app = fake();
    expect(agentAppRow(app.host, 'claude-code').connects).toEqual({ command: `claude mcp add --scope user --transport http onlook ${LOCAL}`, files: ['~/.claude/settings.json'], after: 'signs-in' });
    const codex = agentAppRow(app.host, 'codex').connects;
    expect(codex).toEqual({ command: `codex mcp add onlook --url ${LOCAL}`, files: ['~/.codex/config.toml'], after: 'opens-browser' });
    await connectAgentApp(app.host, { id: 'codex' });
    expect(app.signIns).toEqual([`codex: ${codex?.command}`]);
    expect(agentAppRow(app.host, 'claude-desktop').connects).toBeUndefined();
    expect(agentAppRow(fake({ localUrl: undefined }).host, 'claude-code').connects).toBeUndefined();
    expect(agentAppRow(fake({ hasTerminal: false }).host, 'claude-code').connects?.after).toBeUndefined();
  });

  test('a CLI that is not on the login shell’s PATH is named in Connect’s command by the path Onlook runs, quoted where a shell needs it', () => {
    const app = fake();
    app.shownAs.codex = '/Applications/ChatGPT.app/Contents/Resources/codex';
    expect(agentAppRow(app.host, 'codex').connects?.command).toBe(`/Applications/ChatGPT.app/Contents/Resources/codex mcp add onlook --url ${LOCAL}`);
    const spaced = join(app.host.places.home, 'Applications', 'My Apps', 'codex');
    app.shownAs.codex = spaced;
    expect(agentAppRow(app.host, 'codex').connects?.command).toBe(`'${spaced}' mcp add onlook --url ${LOCAL}`);
  });

  test('an entry that is not Onlook’s current one is never asked whether it is signed in', async () => {
    const app = fake();
    write(app.paths.claudeJson, { mcpServers: { onlook: { type: 'http', url: LOCAL_URL } } });
    expect(await checkAgentApp(app.host, 'claude-code')).toBe('signed-out');
    expect(app.calls).toEqual([]);
  });

  test('a person’s own CLAUDE_CONFIG_DIR and CODEX_HOME are where Onlook looks', () => {
    const paths = agentAppPaths({ home: '/h', claudeConfigDir: '/c', codexHome: '/x' });
    expect([paths.claudeJson, paths.claudeSettings, paths.codexConfig]).toEqual(['/c/.claude.json', '/c/settings.json', '/x/config.toml']);
  });

  test('Claude Desktop’s settings are in its own folder on each system', () => {
    expect(agentAppPaths({ home: '/h' }, 'darwin').desktopConfig).toBe('/h/Library/Application Support/Claude/claude_desktop_config.json');
    expect(agentAppPaths({ home: '/h', appData: '/roaming' }, 'win32').desktopConfig).toBe(join('/roaming', 'Claude', 'claude_desktop_config.json'));
    expect(agentAppPaths({ home: '/h' }, 'win32').desktopConfig).toBe(join('/h', 'AppData', 'Roaming', 'Claude', 'claude_desktop_config.json'));
  });
});

describe('whose entry it is', () => {
  test('another address on the hosted server reads as Onlook’s old entry', () => {
    const app = fake();
    write(app.paths.claudeJson, { mcpServers: { onlook: { type: 'http', url: 'https://onlook.example/mcp/older' } } });
    expect(agentAppRow(app.host, 'claude-code').entry).toBe('stale');
    write(app.paths.claudeJson, { mcpServers: { onlook: { type: 'http', url: 'https://elsewhere.example/mcp' } } });
    expect(agentAppRow(app.host, 'claude-code').entry).toBe('foreign');
  });

  test('any install’s bridge reads as Onlook’s old entry in every app', () => {
    const app = fake();
    write(app.paths.claudeJson, { mcpServers: { onlook: { type: 'stdio', ...BRIDGE } } });
    write(app.paths.codexConfig, `[mcp_servers.onlook]\ncommand = "/old/node"\nargs = ["${BRIDGE.args[0]}"]\n`);
    write(app.paths.desktopConfig, { mcpServers: { onlook: BRIDGE } });
    for (const id of ['claude-code', 'codex', 'claude-desktop'] as const) expect(agentAppRow(app.host, id).entry).toBe('stale');
  });

  test('Claude Code’s legacy config file is where Onlook reads, writes and removes when it exists', async () => {
    const app = fake();
    const legacy = join(app.host.places.home, '.claude', '.config.json');
    write(legacy, { numStartups: 1 });
    expect((await connectAgentApp(app.host, { id: 'claude-code' })).ok).toBe(true);
    expect(json(legacy)['mcpServers']['onlook']['url']).toBe(LOCAL);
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
    expect(json(app.paths.claudeJson)['mcpServers']['onlook']['url']).toBe(LOCAL);
    expect(await removeAgentApp(app.host, 'claude-code')).toMatchObject({ ok: true, row: { entry: 'foreign' } });
    expect(json(app.paths.claudeJson)['mcpServers']['onlook']).toEqual(theirs);
  });

  test('Claude Code: a Replace whose add fails puts the person’s entry straight back', async () => {
    const app = fake();
    write(app.paths.claudeJson, { mcpServers: { onlook: theirs } });
    const host: AgentAppHost = { ...app.host, run: (bin, args) => (args[1] === 'add' ? Promise.resolve({ code: 1, out: '' }) : app.host.run(bin, args)) };
    expect(await connectAgentApp(host, { id: 'claude-code', replace: true })).toMatchObject({ ok: false, failure: 'cli-failed' });
    expect(json(app.paths.claudeJson)['mcpServers']['onlook']).toEqual(theirs);
  });

  test('Codex: the table Replace took, with its sub-tables, comes back on Remove', async () => {
    const app = fake();
    const block = '[mcp_servers.onlook]\ncommand = "their-server"\n\n[mcp_servers.onlook.env]\nKEY = "k"\n';
    write(app.paths.codexConfig, `model = "gpt-5"\n\n${block}`);
    expect((await connectAgentApp(app.host, { id: 'codex', replace: true })).ok).toBe(true);
    expect(readFileSync(app.paths.codexConfig, 'utf8')).toContain(LOCAL);
    expect((await removeAgentApp(app.host, 'codex')).ok).toBe(true);
    const text = readFileSync(app.paths.codexConfig, 'utf8');
    expect(text).toContain('model = "gpt-5"');
    expect(text).toContain(block);
    expect(text).not.toContain(LOCAL);
  });

  test('Claude chat: the desktop entry the old bridge replaced comes back when the bridge comes out', async () => {
    const app = fake();
    write(app.paths.desktopConfig, { mcpServers: { onlook: BRIDGE } });
    write(join(app.host.records, 'claude-desktop.json'), { replaced: { json: theirs } });
    expect((await connectAgentApp(app.host, { id: 'claude-desktop' })).ok).toBe(true);
    expect(json(app.paths.desktopConfig)['mcpServers']['onlook']).toEqual(theirs);
  });

  test('an allow rule the person had before Onlook connected stays after Remove', async () => {
    const app = fake();
    write(app.paths.claudeSettings, { permissions: { allow: [CLAUDE_CODE_ALLOW] } });
    await connectAgentApp(app.host, { id: 'claude-code' });
    expect((await removeAgentApp(app.host, 'claude-code')).ok).toBe(true);
    expect(json(app.paths.claudeSettings)['permissions']['allow']).toEqual([CLAUDE_CODE_ALLOW]);
  });

  test('with no Onlook entry, Remove leaves an allow rule Onlook never added', async () => {
    const app = fake();
    write(app.paths.claudeSettings, { permissions: { allow: [CLAUDE_CODE_ALLOW] } });
    expect((await removeAgentApp(app.host, 'claude-code')).ok).toBe(true);
    expect(json(app.paths.claudeSettings)['permissions']['allow']).toEqual([CLAUDE_CODE_ALLOW]);
  });
});

describe('reading an app’s own sign-in check', () => {
  test('Claude Code: its status line, as `claude mcp get` prints it', () => {
    expect(claudeSignIn('onlook:\n  Scope: User config (available in all your projects)\n  Status: ! Needs authentication\n  Type: http\n')).toBe('signed-out');
    expect(claudeSignIn('onlook:\n  Status: ✓ Connected\n')).toBe('signed-in');
    expect(claudeSignIn('onlook:\n  Status: ✗ Failed to connect\n')).toBe('unknown');
    expect(claudeSignIn('No MCP server named "onlook".')).toBe('unknown');
  });

  test('Codex: the auth status `codex mcp list --json` gives Onlook’s server', () => {
    expect(codexSignIn('[{"name":"other","auth_status":"o_auth"},{"name":"onlook","auth_status":"o_auth"}]')).toBe('signed-in');
    expect(codexSignIn('[{"name":"onlook","auth_status":"not_logged_in"}]')).toBe('signed-out');
    expect(codexSignIn('[{"name":"onlook","auth_status":"unsupported"}]')).toBe('unknown');
    expect(codexSignIn('[]')).toBe('unknown');
    expect(codexSignIn('not json')).toBe('unknown');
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
        return Promise.resolve({ code: 1, out: '' });
      },
    };
    expect(await connectAgentApp(host, { id: 'codex' })).toMatchObject({ ok: false, failure: 'cli-failed' });
    const text = readFileSync(app.paths.codexConfig, 'utf8');
    expect(text).not.toContain(CODEX_APPROVAL_LINE);
    expect(text).toContain('trust_level = "trusted"');
    expect(text).toContain(LOCAL);
  });

  test('a settings folder Onlook may not write lands as a failed row with Onlook’s entry taken back out, not a half-connected app', async () => {
    const app = fake();
    const folder = dirname(app.paths.claudeSettings);
    mkdirSync(folder, { recursive: true });
    chmodSync(folder, 0o500);
    try {
      expect(await connectAgentApp(app.host, { id: 'claude-code' })).toMatchObject({ ok: false, failure: 'permission', row: { entry: 'none' } });
    } finally {
      chmodSync(folder, 0o700);
    }
  });

  test('a Replace whose allow rule cannot be written puts the person’s entry back', async () => {
    const app = fake();
    const theirs = { type: 'http', url: 'https://example.com/mcp' };
    write(app.paths.claudeJson, { mcpServers: { onlook: theirs } });
    const folder = dirname(app.paths.claudeSettings);
    mkdirSync(folder, { recursive: true });
    chmodSync(folder, 0o500);
    try {
      expect(await connectAgentApp(app.host, { id: 'claude-code', replace: true })).toMatchObject({ ok: false, failure: 'permission', row: { entry: 'foreign' } });
    } finally {
      chmodSync(folder, 0o700);
    }
    expect(json(app.paths.claudeJson)['mcpServers']['onlook']).toEqual(theirs);
  });
});
