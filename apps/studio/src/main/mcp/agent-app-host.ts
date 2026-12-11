import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { app, shell } from 'electron';
import { AGENT_APP_IDS, IPC_EMIT, IPC_INVOKE, isAgentAppId, type AgentAppId, type AgentAppSignInEndCause } from '@studio/events';
import { claudeConfigLocation } from '../claude/config-dir.js';
import { scrubStudioSession } from '../claude/env.js';
import { envWithout } from '../env/child.js';
import { devSwitches } from '../env/dev-switches.js';
import { pathExecutable } from '../env/executable.js';
import { userEnv, type Env } from '../env/shell-env.js';
import { flagOn, whenFlagOn } from '../flags/index.js';
import { handle } from '../ipc/bridge.js';
import { log } from '../log/index.js';
import { stateRoot } from '../state/root.js';
import { broadcastToRenderers } from '../tabs/broadcast.js';
import { agentAppRow, checkAgentApp, connectAgentApp, noteClaudeConnectorHeard, removeAgentApp, signInAgentApp, type AgentAppHost, type AgentAppPlaces } from './agent-apps.js';
import type { ClientKind } from './clients.js';
import type { AgentRelay } from '../cloud/client.js';

const logger = log('mcp');
const CLI_TIMEOUT_MS = 20_000;
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;
const CHATGPT_CODEX = join('ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'bin', 'codex');

function scratchHome(): string | undefined {
  const home = devSwitches.agentAppsHome;
  return home === undefined || home === '' ? undefined : home;
}

export function placesFor(env: Env): AgentAppPlaces {
  const scratch = scratchHome();
  if (scratch !== undefined) return { home: scratch };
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

export function appFolders(home: string): string[] {
  return [...(scratchHome() === undefined ? ['/Applications'] : []), join(home, 'Applications')];
}

const KEYCHAIN_COMMANDS: Record<'claude' | 'codex', readonly string[]> = { claude: ['login', 'logout', 'get', 'list'], codex: ['login', 'logout', 'list'] };

/** Sign-ins live in the Keychain, which ignores HOME, so a scratch home runs none (undefined). */
export function cliArgs(bin: 'claude' | 'codex', args: readonly string[], isScratch: boolean): string[] | undefined {
  if (!isScratch) return [...args];
  if (args[0] === 'mcp' && KEYCHAIN_COMMANDS[bin].includes(args[1] ?? '')) return undefined;
  return bin === 'codex' ? ['-c', 'mcp_oauth_credentials_store="file"', ...args] : [...args];
}

/** `claude mcp login` refuses without a terminal; macOS `script` gives it one. */
export function signInCommand(path: string, args: readonly string[], terminal: boolean, platform: NodeJS.Platform): [string, string[]] {
  return terminal && platform === 'darwin' ? ['/usr/bin/script', ['-q', '/dev/null', path, ...args]] : [path, [...args]];
}

/** `script` exits at once when its input is a socket, which is what Node's `'pipe'` is (ONL-3606). */
export function spawnSignIn(path: string, args: readonly string[], options: { terminal: boolean; platform: NodeJS.Platform; cwd: string; env: Env }): ChildProcess {
  const [file, argv] = signInCommand(path, args, options.terminal, options.platform);
  return spawn(file, argv, { cwd: options.cwd, env: options.env, stdio: [options.terminal ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
}

const OUTPUT_KEPT = 4_096;
const TAIL_LINES = 2;
const TAIL_CHARS = 240;
const TERMINAL_CODES = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b[@-_]|[\u0000-\u0008\u000b-\u001f\u007f]/g;

/** The last lines a sign-in printed, for the log: no terminal codes, addresses or home folder. */
export function signInOutputTail(output: string, home: string): string {
  const lines = output
    .replace(TERMINAL_CODES, '')
    .replace(/\bhttps?:\/\/\S+/g, '<url>')
    .split(/\r?\n|\r/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && line !== '^D');
  const tail = lines.slice(-TAIL_LINES).join(' / ');
  return (home === '' ? tail : tail.split(home).join('~')).slice(-TAIL_CHARS);
}

/** How long a timed-out sign-in has to quit after SIGTERM before it is killed. */
const KILL_GRACE_MS = 2_000;

/** How long a sign-in that has exited waits for its output to close before it is heard as ended anyway. */
const CLOSE_GRACE_MS = 1_000;

/** `onEnded` hears a sign-in that ended on its own, never one stopped or replaced; one still running after `timeoutMs` is stopped and heard as timed out. */
export function signInBook(onEnded: (id: AgentAppId, code: number, cause: AgentAppSignInEndCause) => void, options: { home?: string; timeoutMs?: number; killGraceMs?: number } = {}) {
  const home = options.home ?? homedir();
  const timeoutMs = options.timeoutMs ?? SIGN_IN_TIMEOUT_MS;
  const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
  const live = new Map<AgentAppId, ChildProcess>();
  const stop = (id: AgentAppId): void => {
    const running = live.get(id);
    if (running === undefined) return;
    live.delete(id);
    running.kill();
  };
  const start = (id: AgentAppId, child: ChildProcess, command: string): Promise<number> => {
    stop(id);
    live.set(id, child);
    let output = '';
    const keep = (chunk: Buffer | string): void => {
      output = (output + String(chunk)).slice(-OUTPUT_KEPT);
    };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    let isTimedOut = false;
    let killer: ReturnType<typeof setTimeout> | undefined;
    const hasExited = (): boolean => child.exitCode !== null || child.signalCode !== null;
    const timer = setTimeout(() => {
      if (live.get(id) !== child || hasExited()) return;
      isTimedOut = true;
      child.kill();
      killer = setTimeout(() => {
        if (!hasExited()) child.kill('SIGKILL');
      }, killGraceMs);
    }, timeoutMs);
    return new Promise<number>((resolve) => {
      let isEnded = false;
      let grace: ReturnType<typeof setTimeout> | undefined;
      const end = (code: number): void => {
        if (isEnded) return;
        isEnded = true;
        clearTimeout(timer);
        clearTimeout(killer);
        clearTimeout(grace);
        const cause: AgentAppSignInEndCause = isTimedOut ? 'timed-out' : 'exited';
        logger.info('agent app sign-in ended', { app: id, command, code, cause, stdout: signInOutputTail(output, home) });
        if (live.get(id) === child) {
          live.delete(id);
          onEnded(id, code, cause);
        }
        resolve(code);
      };
      child.once('error', () => end(127));
      child.once('exit', (code) => {
        clearTimeout(timer);
        clearTimeout(killer);
        grace = setTimeout(() => end(code ?? 1), CLOSE_GRACE_MS);
      });
      child.once('close', (code) => end(code ?? 1));
    });
  };
  return { start, stop, has: (id: AgentAppId): boolean => live.has(id) };
}

const signIns = signInBook((id, code, cause) => broadcastToRenderers(IPC_EMIT.agentAppSignInEnded, code === 0 ? { id, isSignedIn: true } : { id, isSignedIn: false, cause }));
const stopSignIn = signIns.stop;

/** A scratch home runs only a stand-in Claude CLI, since the real one's storage is not proven to stay out of the Keychain. */
export function scratchClaude(): string | undefined {
  const bin = devSwitches.claudeBin;
  return bin === undefined || bin === '' ? undefined : bin;
}

let relayOf: () => Pick<AgentRelay, 'serverUrl'> | undefined = () => undefined;

async function agentAppHost(): Promise<AgentAppHost> {
  const env = await userEnv();
  const places = placesFor(env);
  const folders = appFolders(places.home);
  const isScratch = scratchHome() !== undefined;
  const find = (bin: 'claude' | 'codex' | 'agy'): string | undefined => {
    if (bin === 'claude' && isScratch) return scratchClaude();
    const onPath = pathExecutable(bin, env);
    if (onPath !== undefined || bin !== 'codex') return onPath;
    return folders.map((folder) => join(folder, CHATGPT_CODEX)).find((path) => existsSync(path));
  };
  const run = (bin: 'claude' | 'codex', args: readonly string[]): Promise<{ code: number; out: string }> => {
    const path = find(bin);
    if (path === undefined) return Promise.resolve({ code: 127, out: '' });
    const argv = cliArgs(bin, args, isScratch);
    if (argv === undefined) return Promise.resolve({ code: 0, out: '' });
    return new Promise((resolve) => {
      execFile(path, argv, { cwd: places.home, env: childEnv(env, places), timeout: CLI_TIMEOUT_MS }, (error, stdout) => {
        const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1;
        if (code !== 0) logger.warn('agent app cli failed', { bin, command: args.slice(0, 2).join(' '), code });
        resolve({ code, out: String(stdout) });
      });
    });
  };
  return {
    places,
    hostedUrl: relayOf()?.serverUrl(),
    hasTerminal: process.platform === 'darwin',
    find,
    hasApp: (bundle) => folders.some((folder) => existsSync(join(folder, bundle))),
    run,
    startSignIn: (id, bin, args, { terminal }) => {
      stopSignIn(id);
      const path = find(bin);
      if (path === undefined) return { exited: Promise.resolve(127) };
      const cli = cliArgs(bin, args, isScratch);
      if (cli === undefined) return { exited: Promise.resolve(0) };
      const child = spawnSignIn(path, cli, { terminal, platform: process.platform, cwd: places.home, env: childEnv(env, places) });
      return { exited: signIns.start(id, child, args.slice(0, 2).join(' ')) };
    },
    stopSignIn,
    isSigningIn: signIns.has,
    open: (url) => shell.openExternal(url).then(() => true, () => false),
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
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
let isConnectorHeard = false;

export function reportAgentAppActivity(kind: ClientKind, what: 'connected' | 'called', via: 'cloud' | 'local'): void {
  if (!flagOn('outside-agent-setup')) return;
  const id = appForClient(kind) ?? null;
  if (what === 'called') {
    if (id === 'claude-desktop' && via === 'cloud' && !isConnectorHeard) {
      isConnectorHeard = true;
      noteClaudeConnectorHeard({ records: join(stateRoot(), 'agent-apps') }, relayOf()?.serverUrl());
    }
    if (called.has(id)) return;
    called.add(id);
    logger.info('agent app first call', { app: id ?? 'other', via });
  }
  broadcastToRenderers(IPC_EMIT.agentAppActivity, { id, what });
}

export function registerAgentAppHandlers(relay: () => Pick<AgentRelay, 'serverUrl'> | undefined): void {
  whenFlagOn('outside-agent-setup', () => {
    relayOf = relay;
    app.on('will-quit', () => {
      for (const id of AGENT_APP_IDS) stopSignIn(id);
    });
    handle(IPC_INVOKE.agentAppsList, async () => {
      const host = await agentAppHost();
      return { rows: AGENT_APP_IDS.map((id) => agentAppRow(host, id)), connectionFile: join(stateRoot(), 'mcp.json'), ...(host.hostedUrl === undefined ? {} : { hostedUrl: host.hostedUrl }) };
    });
    handle(IPC_INVOKE.agentAppsConnect, async (_event, request) => {
      if (!isAgentAppId(request.id)) throw new Error('unknown agent app');
      const result = await connectAgentApp(await agentAppHost(), { id: request.id, ...(request.replace === true ? { replace: true } : {}) });
      logger.info('agent app connect', { app: request.id, ok: result.ok, ...(result.ok ? {} : { failure: result.failure }) });
      return result;
    });
    handle(IPC_INVOKE.agentAppsSignIn, async (_event, id) => {
      if (!isAgentAppId(id)) throw new Error('unknown agent app');
      const result = await signInAgentApp(await agentAppHost(), id);
      logger.info('agent app sign-in', { app: id, ok: result.ok, ...(result.ok ? {} : { failure: result.failure }) });
      return result;
    });
    handle(IPC_INVOKE.agentAppsCheck, async (_event, id) => {
      if (!isAgentAppId(id)) throw new Error('unknown agent app');
      return checkAgentApp(await agentAppHost(), id);
    });
    handle(IPC_INVOKE.agentAppsRemove, async (_event, request) => {
      const { id } = request;
      if (!isAgentAppId(id)) throw new Error('unknown agent app');
      if (id === 'claude-desktop') isConnectorHeard = false;
      const result = await removeAgentApp(await agentAppHost(), id, { wasRevoked: request.wasRevoked === true });
      logger.info('agent app remove', { app: id, ok: result.ok, ...(result.ok ? {} : { failure: result.failure }) });
      return result;
    });
  });
}
