import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { AGENT_APP_IDS, IPC_EMIT, IPC_INVOKE, isAgentAppId, type AgentAppId } from '@studio/events';
import { claudeConfigLocation } from '../claude/config-dir.js';
import { scrubStudioSession } from '../claude/env.js';
import { envWithout } from '../env/child.js';
import { devSwitches } from '../env/dev-switches.js';
import { pathExecutable } from '../env/executable.js';
import { userEnv, type Env } from '../env/shell-env.js';
import { flagOn } from '../flags/index.js';
import { handle } from '../ipc/bridge.js';
import { log } from '../log/index.js';
import { stateRoot } from '../state/root.js';
import { broadcastToRenderers } from '../tabs/broadcast.js';
import { agentAppRow, connectAgentApp, removeAgentApp, type AgentAppHost, type AgentAppPlaces } from './agent-apps.js';
import type { ClientKind } from './clients.js';
import type { McpConnectionFile } from './server.js';
import { BRIDGE_FILE } from './stdio.js';

const logger = log('mcp');
const CLI_TIMEOUT_MS = 20_000;

function readConnectionFile(): Partial<McpConnectionFile> | undefined {
  try {
    return JSON.parse(readFileSync(join(stateRoot(), 'mcp.json'), 'utf8')) as Partial<McpConnectionFile>;
  } catch {
    return undefined;
  }
}

/** Only a file this process wrote names a running server: an earlier launch's stays on disk after it quits. */
export function liveConnection(value: Partial<McpConnectionFile> | undefined, pid: number): McpConnectionFile | undefined {
  if (value === undefined || value.pid !== pid) return undefined;
  return typeof value.tokenUrl === 'string' && typeof value.token === 'string' ? (value as McpConnectionFile) : undefined;
}

/** A launch that names `STUDIO_AGENT_APPS_HOME` reads and writes agent apps only there, whatever the shell names. */
export function placesFor(env: Env): AgentAppPlaces {
  const scratch = devSwitches.agentAppsHome;
  if (scratch !== undefined && scratch !== '') return { home: scratch };
  const claude = claudeConfigLocation(env);
  const codexHome = env['CODEX_HOME'];
  return {
    home: homedir(),
    ...(claude.place === 'override' ? { claudeConfigDir: claude.dir } : {}),
    ...(codexHome !== undefined && codexHome !== '' && !codexHome.startsWith(stateRoot()) ? { codexHome } : {}),
  };
}

export function childEnv(env: Env, places: AgentAppPlaces): Env {
  const base = envWithout(scrubStudioSession(env), ['CLAUDE_CONFIG_DIR', 'CODEX_HOME']);
  return {
    ...base,
    HOME: places.home,
    ...(places.claudeConfigDir === undefined ? {} : { CLAUDE_CONFIG_DIR: places.claudeConfigDir }),
    ...(places.codexHome === undefined ? {} : { CODEX_HOME: places.codexHome }),
  };
}

/** A scratch home never looks in the machine's /Applications. */
export function appFolders(home: string): string[] {
  const scratch = devSwitches.agentAppsHome !== undefined && devSwitches.agentAppsHome !== '';
  return [...(scratch ? [] : ['/Applications']), join(home, 'Applications')];
}

async function agentAppHost(): Promise<AgentAppHost> {
  const env = await userEnv();
  const places = placesFor(env);
  const find = (bin: string): string | undefined => pathExecutable(bin, env);
  const run = (bin: string, args: readonly string[]): Promise<{ code: number }> => {
    const path = find(bin);
    if (path === undefined) return Promise.resolve({ code: 127 });
    return new Promise((resolve) => {
      execFile(path, [...args], { cwd: places.home, env: childEnv(env, places), timeout: CLI_TIMEOUT_MS }, (error) => {
        const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1;
        if (code !== 0) logger.warn('agent app cli failed', { bin, command: args.slice(0, 2).join(' '), code });
        resolve({ code });
      });
    });
  };
  return {
    places,
    find: (bin) => find(bin),
    hasApp: (bundle) => appFolders(places.home).some((folder) => existsSync(join(folder, bundle))),
    run,
    connection: () => liveConnection(readConnectionFile(), process.pid),
    ownership: () => {
      const token = readConnectionFile()?.token;
      return { token: typeof token === 'string' ? token : undefined, bridge: join(stateRoot(), BRIDGE_FILE) };
    },
    records: join(stateRoot(), 'agent-apps'),
  };
}

function appForClient(kind: ClientKind): AgentAppId | undefined {
  switch (kind) {
    case 'claude-code':
      return 'claude-code';
    case 'codex':
      return 'codex';
    case 'claude-desktop':
    case 'claude-desktop-folder':
      return 'claude-desktop';
    case 'gemini':
      return 'antigravity';
    case 'other':
      return undefined;
  }
}

const called = new Set<AgentAppId | null>();

export function reportAgentAppActivity(kind: ClientKind, what: 'connected' | 'called', via: 'cloud' | 'local'): void {
  if (!flagOn('outside-agent-setup')) return;
  const id = appForClient(kind) ?? null;
  if (what === 'called') {
    if (called.has(id)) return;
    called.add(id);
    logger.info('agent app first call', { app: id ?? 'other', via });
  }
  broadcastToRenderers(IPC_EMIT.agentAppActivity, { id, what });
}

export function registerAgentAppHandlers(): void {
  if (!flagOn('outside-agent-setup')) return;
  handle(IPC_INVOKE.agentAppsList, async () => {
    const host = await agentAppHost();
    return { rows: AGENT_APP_IDS.map((id) => agentAppRow(host, id)), connectionFile: join(stateRoot(), 'mcp.json') };
  });
  handle(IPC_INVOKE.agentAppsConnect, async (_event, request) => {
    if (!isAgentAppId(request.id)) throw new Error('unknown agent app');
    const result = await connectAgentApp(await agentAppHost(), { id: request.id, ...(request.replace === true ? { replace: true } : {}) });
    logger.info('agent app connect', { app: request.id, ok: result.ok, ...(result.ok ? {} : { failure: result.failure }) });
    return result;
  });
  handle(IPC_INVOKE.agentAppsRemove, async (_event, id) => {
    if (!isAgentAppId(id)) throw new Error('unknown agent app');
    const result = await removeAgentApp(await agentAppHost(), id);
    logger.info('agent app remove', { app: id, ok: result.ok, ...(result.ok ? {} : { failure: result.failure }) });
    return result;
  });
}
