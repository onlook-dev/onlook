import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, win32 } from 'node:path';
import { app, shell } from 'electron';
import { spawn as spawnPty, type IPty } from 'node-pty';
import { AGENT_APP_IDS, IPC_EMIT, IPC_INVOKE, isAgentAppId, type AgentAppId, type AgentAppSignInEndCause, type AgentSignIn, type LocalAgentServerFailure } from '@studio/events';
import { claudeConfigLocation } from '../claude/config-dir.js';
import { scrubStudioSession } from '../claude/env.js';
import { envWithout, signalGroup } from '../env/child.js';
import { devSwitches } from '../env/dev-switches.js';
import { pathExecutable } from '../env/executable.js';
import { hostPlatform, isMac, isWindows } from '../env/platform.js';
import { userEnv, type Env } from '../env/shell-env.js';
import { windowsLaunch } from '../env/windows.js';
import { withCurrentWindowsPath } from '../env/windows-path.js';
import { handle } from '../ipc/bridge.js';
import { log } from '../log/index.js';
import { stateRoot } from '../state/root.js';
import { broadcastToRenderers } from '../tabs/broadcast.js';
import { agentAppRow, checkAgentApp, connectAgentApp, noteClaudeConnectorHeard, removeAgentApp, signInAgentApp, windowsAppData, type AgentAppHost, type AgentAppPlaces, type LocalAppId, type LocalSignIns } from './agent-apps.js';
import { provideOnlookAddresses } from './own-addresses.js';
import { appOfClient, CLAUDE_CODE_CLIENT, CODEX_CLIENT, type LocalAuth } from './local-auth.js';
import { SETUP_CLIENT_APP, type ClientKind } from './clients.js';
import { currentWindowsAppInstalls, type WindowsAppInstalls } from './windows-app-installs.js';
import type { AgentRelay } from '../cloud/client.js';

const logger = log('mcp');
const CLI_TIMEOUT_MS = 20_000;
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;
const CHATGPT_CODEX = join('ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'bin', 'codex');

function scratchHome(): string | undefined {
  const home = devSwitches.agentAppsHome;
  return home === undefined || home === '' ? undefined : home;
}

const isSet = (value: string | undefined): value is string => value !== undefined && value !== '';

export function placesFor(env: Env, platform: NodeJS.Platform = hostPlatform()): AgentAppPlaces {
  const scratch = scratchHome();
  if (scratch !== undefined) return { home: scratch };
  const claude = claudeConfigLocation(env);
  const codexHome = env['CODEX_HOME'];
  const appData = isWindows(platform) ? env['APPDATA'] : undefined;
  const localAppData = isWindows(platform) ? env['LOCALAPPDATA'] : undefined;
  return {
    home: homedir(),
    ...(claude.place === 'override' ? { claudeConfigDir: claude.dir } : {}),
    ...(isSet(codexHome) && !codexHome.startsWith(stateRoot()) ? { codexHome } : {}),
    ...(isSet(appData) ? { appData } : {}),
    ...(isSet(localAppData) ? { localAppData } : {}),
  };
}

export function childEnv(env: Env, places: AgentAppPlaces): Env {
  const base = envWithout(scrubStudioSession(env), ['CLAUDE_CONFIG_DIR', 'CODEX_HOME']);
  return {
    ...base,
    HOME: places.home,
    CLAUDE_AGENT_SDK_CLIENT_APP: SETUP_CLIENT_APP,
    ...(places.claudeConfigDir === undefined ? {} : { CLAUDE_CONFIG_DIR: places.claudeConfigDir }),
    ...(places.codexHome === undefined ? {} : { CODEX_HOME: places.codexHome }),
  };
}

const DESKTOP_CLAUDE = join('Library', 'Application Support', 'Claude', 'claude-code');
const DESKTOP_CLAUDE_BIN = join('claude.app', 'Contents', 'MacOS', 'claude');

function folderNames(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

function newerFirst(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let at = 0; at < Math.max(left.length, right.length); at++) {
    const diff = (right[at] ?? 0) - (left[at] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** The newest Claude Code that Claude Desktop finished installing for its Code tab; Desktop writes `.verified` beside a complete copy (ONL-3627). */
export function desktopClaude(home: string): string | undefined {
  const root = join(home, DESKTOP_CLAUDE);
  const versions = folderNames(root).filter((name) => /^\d+(?:\.\d+)+$/.test(name)).sort(newerFirst);
  for (const version of versions) {
    const copies = folderNames(join(root, version)).sort();
    const copy = copies.find((name) => existsSync(join(root, version, name, '.verified')) && existsSync(join(root, version, name, DESKTOP_CLAUDE_BIN)));
    if (copy !== undefined) return join(root, version, copy, DESKTOP_CLAUDE_BIN);
  }
  return undefined;
}

/** Windows keeps no version copy folder or app bundle: `claude-code\<version>\claude.exe`, with `.verified` beside it once complete. */
function windowsDesktopClaude(places: AgentAppPlaces): string | undefined {
  const root = join(windowsAppData(places).roaming, 'Claude', 'claude-code');
  const versions = folderNames(root).filter((name) => /^\d+(?:\.\d+)+$/.test(name)).sort(newerFirst);
  const version = versions.find((name) => existsSync(join(root, name, '.verified')) && existsSync(join(root, name, 'claude.exe')));
  return version === undefined ? undefined : join(root, version, 'claude.exe');
}

/** Where each vendor's own Windows installer puts its CLI: Codex's links `Programs\OpenAI\Codex\bin` to its copy under the Codex home, and Antigravity's may leave `agy\bin` off the Path. */
function windowsInstalls(bin: 'codex' | 'agy', places: AgentAppPlaces): string[] {
  const { local } = windowsAppData(places);
  if (bin === 'agy') return [join(local, 'agy', 'bin', 'agy.exe')];
  return [
    join(local, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'),
    join(places.codexHome ?? join(places.home, '.codex'), 'packages', 'standalone', 'current', 'bin', 'codex.exe'),
  ];
}

/** Off the PATH: the copy a desktop app keeps, or where the vendor's installer puts it. macOS looks in Claude Desktop and the ChatGPT app; Windows' ChatGPT app carries no Codex. */
export function installedOffPath(bin: 'claude' | 'codex' | 'agy', places: AgentAppPlaces, folders: readonly string[], platform: NodeJS.Platform = hostPlatform()): string | undefined {
  if (isWindows(platform)) return bin === 'claude' ? windowsDesktopClaude(places) : windowsInstalls(bin, places).find((path) => existsSync(path));
  if (bin === 'agy') return undefined;
  if (bin === 'claude') return isMac(platform) ? desktopClaude(places.home) : undefined;
  return folders.map((folder) => join(folder, CHATGPT_CODEX)).find((path) => existsSync(path));
}

export function appFolders(home: string): string[] {
  return [...(scratchHome() === undefined ? ['/Applications'] : []), join(home, 'Applications')];
}

const KEYCHAIN_COMMANDS: Record<'claude' | 'codex', readonly string[]> = { claude: ['login', 'logout', 'get', 'list'], codex: ['login', 'logout', 'list'] };

/** On macOS Codex keeps sign-ins in the file store, since the ChatGPT app never reads the Keychain; a scratch home runs no sign-in command (undefined). */
export function cliArgs(bin: 'claude' | 'codex', args: readonly string[], isScratch: boolean, platform: NodeJS.Platform = process.platform): string[] | undefined {
  if (isScratch && args[0] === 'mcp' && KEYCHAIN_COMMANDS[bin].includes(args[1] ?? '')) return undefined;
  return bin === 'codex' && (isScratch || platform === 'darwin') ? ['-c', 'mcp_oauth_credentials_store="file"', ...args] : [...args];
}

/** The apps whose sign-in Onlook runs in a terminal of its own; on Windows only Claude Code's, since Codex's login there is not yet understood. */
export function terminalSignIns(platform: NodeJS.Platform, isPtyOff: boolean): readonly LocalAppId[] {
  if (isPtyOff) return [];
  if (platform === 'darwin') return ['claude-code', 'codex'];
  return platform === 'win32' ? ['claude-code'] : [];
}

/** The parts of a running sign-in the book reads: a child process, or a terminal Onlook holds for one. */
export interface SignInChild {
  stdout?: { on: (event: 'data', listener: (chunk: Buffer | string) => void) => unknown } | null;
  stderr?: { on: (event: 'data', listener: (chunk: Buffer | string) => void) => unknown } | null;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals): boolean;
  /** Types into the terminal Onlook holds for the sign-in; absent for a plain child. */
  write?: (data: string) => void;
  once(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'exit' | 'close', listener: (code: number | null) => void): unknown;
}

/** Through cmd.exe, killing the child would leave the CLI running, so the whole tree is ended. */
function startAgentCli(path: string, args: readonly string[], options: { cwd: string; env: Env }): ChildProcessWithoutNullStreams {
  const launch = windowsLaunch(path, [...args], options.env);
  const child = spawn(launch.bin, launch.args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    ...(launch.windowsVerbatimArguments === undefined ? {} : { windowsVerbatimArguments: launch.windowsVerbatimArguments }),
  });
  if (!launch.isThroughCmd) return child;
  const own = { pid: child.pid, kill: child.kill.bind(child) };
  child.kill = (signal?: NodeJS.Signals | number): boolean => {
    if (child.exitCode !== null || child.signalCode !== null) return false;
    signalGroup(own, typeof signal === 'string' ? signal : 'SIGTERM', 'signal-child');
    return true;
  };
  return child;
}

/** A sign-in that waits on the browser, with its input held open so it never reads an end of input. */
export function spawnSignIn(path: string, args: readonly string[], options: { cwd: string; env: Env }): SignInChild {
  return startAgentCli(path, args, options);
}

export interface AgentCliRun {
  code: number;
  out: string;
  /** What the CLI printed to stderr, the last part only. */
  err: string;
  /** Why the CLI never started, when it didn't. */
  error?: string;
}

/** A CLI that cannot start answers 127, as a shell would, instead of throwing. */
export function runAgentCli(path: string, args: readonly string[], options: { cwd: string; env: Env; timeoutMs: number }): Promise<AgentCliRun> {
  return new Promise((resolve) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = startAgentCli(path, args, options);
    } catch (error) {
      resolve({ code: 127, out: '', err: '', error: startError(error) });
      return;
    }
    let out = '';
    let err = '';
    let isTimedOut = false;
    let isDone = false;
    const finish = (result: AgentCliRun): void => {
      if (isDone) return;
      isDone = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      isTimedOut = true;
      child.kill();
    }, options.timeoutMs);
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      out += chunk;
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      err = (err + chunk).slice(-OUTPUT_KEPT);
    });
    child.once('error', (error) => finish({ code: 127, out, err, error: startError(error) }));
    child.once('close', (code) => finish({ code: isTimedOut || code === null ? 1 : code, out, err }));
  });
}

function startError(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === 'string' ? code : 'unknown';
}

/** node-pty throws an error on its socket that nobody listens for, and a write can fail once the CLI has gone: neither may reach main uncaught. */
export function holdTerminal(terminal: IPty): (data: string) => void {
  (terminal as IPty & { on: (event: 'error', listener: (error: Error) => void) => void }).on('error', (error) => {
    logger.warn('agent app sign-in terminal error', { error: error.message });
  });
  return (data) => {
    try {
      terminal.write(data);
    } catch (error) {
      logger.warn('agent app sign-in terminal not written', { error: error instanceof Error ? error.message : 'unknown' });
    }
  };
}

/** On Windows node-pty 1.1.0 keeps a terminal's console until kill() and its output thread until output after that, so a finished sign-in would hold both for good. */
export function releaseWindowsTerminal(terminal: IPty, isKilled: boolean): void {
  try {
    if (!isKilled) terminal.kill();
  } catch {}
  try {
    void Promise.resolve((terminal as IPty & { _agent?: { _conoutSocketWorker?: { dispose?: () => unknown } } })._agent?._conoutSocketWorker?.dispose?.()).catch(() => undefined);
  } catch {}
}

/** `--no-browser` sign-ins refuse without a terminal and read the pasted answer from it, so Onlook gives them one nobody types into. */
export function spawnTerminalSignIn(path: string, args: readonly string[], options: { cwd: string; env: Env }, platform: NodeJS.Platform = process.platform): SignInChild {
  const launch = windowsLaunch(path, [...args], options.env, platform);
  const [bin, argv] = launch.isThroughCmd ? [path, [...args]] : [launch.bin, launch.args];
  const terminal = spawnPty(bin, argv, { name: 'xterm-color', cols: 1000, rows: 40, cwd: options.cwd, env: options.env, ...(platform === 'win32' ? { useConptyDll: true } : {}) });
  const write = holdTerminal(terminal);
  let isKilled = false;
  const stdout = new EventEmitter();
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stderr: null,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: (signal?: NodeJS.Signals): boolean => {
      try {
        isKilled = true;
        if (platform === 'win32') terminal.kill();
        else terminal.kill(signal);
        return true;
      } catch {
        return false;
      }
    },
    write,
  });
  let isAttributesAnswered = platform !== 'win32';
  terminal.onData((chunk) => {
    if (!isAttributesAnswered && chunk.includes(DEVICE_ATTRIBUTES_QUERY)) {
      isAttributesAnswered = true;
      write(DEVICE_ATTRIBUTES_REPLY);
    }
    stdout.emit('data', chunk);
  });
  terminal.onExit(({ exitCode }) => {
    if (platform === 'win32') releaseWindowsTerminal(terminal, isKilled);
    child.exitCode = exitCode;
    child.emit('exit', exitCode);
    child.emit('close', exitCode);
  });
  return child;
}

/** OpenConsole asks the terminal what it is before it paints anything, and waits about 3 s for an answer that never comes unless Onlook gives one. */
const DEVICE_ATTRIBUTES_QUERY = '\u001b[c';
const DEVICE_ATTRIBUTES_REPLY = '\u001b[?61c';

/** A sign-in that could not start, heard by the book as ended like any other. */
export function failedSignIn(error: unknown): SignInChild {
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill: (): boolean => false });
  setTimeout(() => child.emit('error', error instanceof Error ? error : new Error('sign-in did not start')), 0);
  return child;
}

const URL_THEN_END = /^([^\s\u001b\u0007"'<>]+)[\s\u001b\u0007"'<>]/;
const LINK_TARGETS = /\u001b\]8;[^;\u0007\u001b]*;([^\u0007\u001b]*)(?:\u0007|\u001b\\)/g;
const UNSEEN_CODES = /\u001b\[\?[0-9;]*[hl]|\u001b\[[0-9;]*m/g;

/** The sign-in address a CLI printed for this server, once printed in full: a terminal link's own copy first, since a terminal redraws its text but never splits a link, else the text with codes that move nothing left out. */
export function authorizeUrlIn(output: string, serverOrigin: string): string | undefined {
  const start = `${serverOrigin}/authorize?`;
  for (const [, target] of output.matchAll(LINK_TARGETS)) if (target?.startsWith(start) === true) return target;
  const text = output.replace(LINK_TARGETS, '').replace(UNSEEN_CODES, '');
  const at = text.indexOf(start);
  return at === -1 ? undefined : URL_THEN_END.exec(text.slice(at))?.[1];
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

/** How long a sign-in Onlook answers has to print its address before it is stopped, so a CLI stuck before it never waits out the whole sign-in. */
const ADDRESS_TIMEOUT_MS = 30_000;

/** `onEnded` hears a sign-in that ended on its own, never one stopped or replaced; one still running after `timeoutMs`, or that hasn't printed what `isPrinted` looks for within `addressTimeoutMs`, is stopped and heard as timed out. */
export function signInBook(onEnded: (id: AgentAppId, code: number, cause: AgentAppSignInEndCause) => void, options: { home?: string; timeoutMs?: number; addressTimeoutMs?: number; killGraceMs?: number } = {}) {
  const home = options.home ?? homedir();
  const timeoutMs = options.timeoutMs ?? SIGN_IN_TIMEOUT_MS;
  const addressTimeoutMs = options.addressTimeoutMs ?? ADDRESS_TIMEOUT_MS;
  const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
  const live = new Map<AgentAppId, SignInChild>();
  const stop = (id: AgentAppId): void => {
    const running = live.get(id);
    if (running === undefined) return;
    live.delete(id);
    running.kill();
  };
  const start = (id: AgentAppId, child: SignInChild, command: string, watch?: (output: string) => void, isPrinted?: (output: string) => boolean, cli?: AgentCliFacts): Promise<number> => {
    stop(id);
    live.set(id, child);
    let output = '';
    let hasPrinted = false;
    const keep = (chunk: Buffer | string): void => {
      output = (output + String(chunk)).slice(-OUTPUT_KEPT);
      if (!hasPrinted && isPrinted?.(output) === true) hasPrinted = true;
      watch?.(output);
    };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    let isTimedOut = false;
    let killer: ReturnType<typeof setTimeout> | undefined;
    const hasExited = (): boolean => child.exitCode !== null || child.signalCode !== null;
    const timeOut = (): void => {
      if (isTimedOut || live.get(id) !== child || hasExited()) return;
      isTimedOut = true;
      child.kill();
      killer = setTimeout(() => {
        if (!hasExited()) child.kill('SIGKILL');
      }, killGraceMs);
    };
    const timer = setTimeout(timeOut, timeoutMs);
    const addressTimer =
      isPrinted === undefined
        ? undefined
        : setTimeout(() => {
            if (!hasPrinted) timeOut();
          }, addressTimeoutMs);
    return new Promise<number>((resolve) => {
      let isEnded = false;
      let grace: ReturnType<typeof setTimeout> | undefined;
      const end = (code: number): void => {
        if (isEnded) return;
        isEnded = true;
        clearTimeout(timer);
        clearTimeout(addressTimer);
        clearTimeout(killer);
        clearTimeout(grace);
        const cause: AgentAppSignInEndCause = isTimedOut ? 'timed-out' : 'exited';
        const heard = isTimedOut && code === 0 ? 1 : code;
        logger.info('agent app sign-in ended', { app: id, command, code: heard, cause, ...cli, stdout: signInOutputTail(output, home) });
        if (live.get(id) === child) {
          live.delete(id);
          onEnded(id, heard, cause);
        }
        resolve(heard);
      };
      child.once('error', () => end(127));
      child.once('exit', (code) => {
        clearTimeout(timer);
        clearTimeout(addressTimer);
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

interface LocalServer {
  url: string;
  auth: LocalAuth;
}

type LocalStartup = { phase: 'disabled' } | { phase: 'listening'; server: LocalServer } | { phase: 'failed'; failure: LocalAgentServerFailure };

let localStartup: LocalStartup | { phase: 'starting'; result: Promise<LocalStartup> } = { phase: 'disabled' };
let localSignInsChanged: () => void = () => undefined;

export function offerLocalStartup(startup: Promise<LocalStartup>): Promise<LocalStartup> {
  const result = startup.then((settled) => {
    if (localStartup.phase === 'starting' && localStartup.result === result) {
      localStartup = settled;
      if (settled.phase === 'listening') localSignInsChanged();
    }
    return settled;
  });
  localStartup = { phase: 'starting', result };
  return result;
}

function localServerNow(): LocalServer | undefined {
  return localStartup.phase === 'listening' ? localStartup.server : undefined;
}

export function hasLocalSignIns(): boolean {
  return (localServerNow()?.auth.approvals().length ?? 0) > 0;
}

export function onLocalSignInsChanged(listener: () => void): void {
  localSignInsChanged = listener;
}

const LOCAL_CLIENTS: Record<LocalAppId, string> = { 'claude-code': CLAUDE_CODE_CLIENT, codex: CODEX_CLIENT };

export function localSignInsOf(auth: Pick<LocalAuth, 'approvals' | 'revoke' | 'expectConnect'> | undefined): LocalSignIns {
  const clientsOf = (id: LocalAppId): string[] => (auth?.approvals() ?? []).filter((approval) => appOfClient(approval.clientId) === id).map((approval) => approval.clientId);
  return {
    isApproved: (id) => clientsOf(id).length > 0,
    revoke: (id) => {
      for (const clientId of new Set([...clientsOf(id), LOCAL_CLIENTS[id]])) auth?.revoke(clientId);
    },
    expectConnect: (id) => auth?.expectConnect(LOCAL_CLIENTS[id]),
  };
}

/** The apps the local server approved, as Settings lists them. */
export function agentSignIns(auth: Pick<LocalAuth, 'approvals'> | undefined): AgentSignIn[] {
  return (auth?.approvals() ?? []).map((approval) => {
    const app = appOfClient(approval.clientId);
    return { clientId: approval.clientId, name: approval.label, isSelfNamed: approval.isSelfNamed, approvedAt: approval.approvedAt, ...(app === undefined ? {} : { app }) };
  });
}

export function noteLocalSignIns(): void {
  broadcastToRenderers(IPC_EMIT.agentSignInsChanged, undefined as void);
  localSignInsChanged();
}

/** A sign-in the CLI prints is answered once, through the server that printed it: at the CLI's callback, or typed at its prompt when the callback doesn't answer. */
export function answerPrinted(id: AgentAppId, server: Pick<LocalServer, 'url'> & { auth: Pick<LocalAuth, 'completeDirect'> }, child: Pick<SignInChild, 'write'>): (output: string) => void {
  const origin = new URL(server.url).origin;
  const type = child.write === undefined ? undefined : (answer: string): void => child.write?.(`${answer}\r`);
  let isAnswered = false;
  return (output) => {
    if (isAnswered) return;
    const url = authorizeUrlIn(output, origin);
    if (url === undefined) return;
    isAnswered = true;
    void server.auth.completeDirect(url, origin, type).then(
      (result) => logger.info('agent app sign-in answered', { app: id, ok: result.ok, ...(result.reason === undefined ? {} : { reason: result.reason }), ...(result.delivered === undefined ? {} : { delivered: result.delivered }) }),
      (error: unknown) => logger.warn('agent app sign-in not answered', { app: id, error: error instanceof Error ? error.message : 'unknown' }),
    );
  };
}

export interface HostReads {
  userEnv: () => Promise<Env>;
  withCurrentPath: (env: Env) => Promise<Env>;
  installs: () => Promise<WindowsAppInstalls | undefined>;
}

const HOST_READS: HostReads = { userEnv, withCurrentPath: (env) => withCurrentWindowsPath(env), installs: currentWindowsAppInstalls };

/** On Windows the Path and the installed apps are read from the registry side by side, so a stalled reg.exe costs one wait; a scratch home reads no installs. */
export async function hostEnvironment(platform: NodeJS.Platform, isScratch: boolean, reads: HostReads = HOST_READS): Promise<{ env: Env; installs: WindowsAppInstalls | undefined }> {
  if (!isWindows(platform)) return { env: await reads.userEnv(), installs: undefined };
  const [env, installs] = await Promise.all([reads.userEnv().then(reads.withCurrentPath), isScratch ? Promise.resolve(undefined) : reads.installs()]);
  return { env, installs: installs ?? undefined };
}

/** Where the CLI Onlook runs came from: the PATH, a vendor's own installer, a copy inside a desktop app, the Codex Store app, or a stand-in a scratch home names. */
type AgentCliSource = 'path' | 'installer' | 'desktop-app' | 'store-app' | 'stand-in';

export interface AgentCli {
  path: string;
  source: AgentCliSource;
}

/** PATH first, then where the vendor's own installer puts the CLI, then the copy inside the Codex Store app. */
export function locateAgentCli(bin: 'claude' | 'codex' | 'agy', env: Env, places: AgentAppPlaces, folders: readonly string[], installs: WindowsAppInstalls | undefined, platform: NodeJS.Platform = hostPlatform()): AgentCli | undefined {
  const onPath = pathExecutable(bin, env, platform);
  if (onPath !== undefined) return { path: onPath, source: 'path' };
  const offPath = installedOffPath(bin, places, folders, platform);
  if (offPath !== undefined) return { path: offPath, source: bin === 'claude' || !isWindows(platform) ? 'desktop-app' : 'installer' };
  const store = bin === 'codex' ? installs?.codex : undefined;
  return store === undefined ? undefined : { path: store, source: 'store-app' };
}

/** A CLI that failed to start once this launch is not started again: Windows refuses some installs, the Codex Store app's copy among them. */
export function canRunAgentCli(cli: AgentCli | undefined, unstartable: ReadonlySet<string>): boolean {
  return cli !== undefined && !unstartable.has(cli.path);
}

const unstartable = new Set<string>();

const REFUSED_START = new Set(['EPERM', 'EACCES', 'UNKNOWN']);

/** Only Windows refusing the file marks it: a CLI missing mid-update, or a kill that failed, is tried again. */
export function isRefusedStart(code: string | undefined): boolean {
  return code !== undefined && REFUSED_START.has(code);
}

export function findAgentCli(bin: 'claude' | 'codex' | 'agy', env: Env, places: AgentAppPlaces, folders: readonly string[], installs: WindowsAppInstalls | undefined, platform: NodeJS.Platform = hostPlatform()): string | undefined {
  return locateAgentCli(bin, env, places, folders, installs, platform)?.path;
}

/** What the log may say about the CLI Onlook ran: the kind of install, the kind of folder and file, and a Store package's version, never the path, which names the person. */
export interface AgentCliFacts {
  cli: AgentCliSource;
  cli_place: 'store-alias' | 'store-package' | 'local-app-data' | 'app-data' | 'program-files' | 'applications' | 'home' | 'system' | 'other';
  cli_type: 'exe' | 'cmd' | 'bat' | 'ps1' | 'js' | 'none' | 'other';
  cli_package?: string;
}

const STORE_PACKAGE = /\\WindowsApps\\[\w.]+?_(\d+(?:\.\d+){1,3})_[\w~]+__\w+\\/i;

export function agentCliFacts(cli: AgentCli, places: AgentAppPlaces, env: Env, platform: NodeJS.Platform = hostPlatform()): AgentCliFacts {
  const windows = isWindows(platform);
  const path = windows ? cli.path.toLowerCase() : cli.path;
  const under = (root: string | undefined): boolean => {
    if (root === undefined || root === '') return false;
    const folder = windows ? win32.join(root.toLowerCase(), '\\') : join(root, '/');
    return path.startsWith(folder);
  };
  const extension = /\.([a-z0-9]+)$/i.exec(windows ? win32.basename(cli.path) : cli.path.split('/').pop() ?? '')?.[1]?.toLowerCase();
  const cli_type: AgentCliFacts['cli_type'] = extension === undefined ? 'none' : extension === 'exe' || extension === 'cmd' || extension === 'bat' || extension === 'ps1' || extension === 'js' ? extension : 'other';
  const storePackage = windows ? STORE_PACKAGE.exec(cli.path)?.[1] : undefined;
  const programFiles = [env['ProgramFiles'], env['ProgramFiles(x86)'], env['ProgramW6432'], 'C:\\Program Files'];
  const cli_place: AgentCliFacts['cli_place'] = windows
    ? path.includes('\\windowsapps\\') && under(places.localAppData)
      ? 'store-alias'
      : path.includes('\\windowsapps\\')
        ? 'store-package'
        : under(places.localAppData)
          ? 'local-app-data'
          : under(places.appData)
            ? 'app-data'
            : programFiles.some(under)
              ? 'program-files'
              : under(places.home)
                ? 'home'
                : 'other'
    : under('/Applications') || under(join(places.home, 'Applications'))
      ? 'applications'
      : under(places.home)
        ? 'home'
        : /^\/(?:usr|opt|bin|sbin|nix)\//.test(path)
          ? 'system'
          : 'other';
  return { cli: cli.source, cli_place, cli_type, ...(storePackage === undefined ? {} : { cli_package: storePackage }) };
}

/** Windows apps are known from the registry; elsewhere an app bundle in an Applications folder. */
export function hasAgentApp(bundle: 'Antigravity.app', folders: readonly string[], installs: WindowsAppInstalls | undefined): boolean {
  return installs === undefined ? folders.some((folder) => existsSync(join(folder, bundle))) : installs.antigravity !== undefined;
}

async function agentAppHost(): Promise<AgentAppHost & { localServerFailure?: LocalAgentServerFailure }> {
  const isScratch = scratchHome() !== undefined;
  const { env, installs } = await hostEnvironment(hostPlatform(), isScratch);
  while (localStartup.phase === 'starting') await localStartup.result;
  const startup = localStartup;
  const localServer = localServerNow();
  const places = placesFor(env);
  const folders = appFolders(places.home);
  const locate = (bin: 'claude' | 'codex' | 'agy'): AgentCli | undefined => {
    if (bin === 'claude' && isScratch) {
      const standIn = scratchClaude();
      return standIn === undefined ? undefined : { path: standIn, source: 'stand-in' };
    }
    return locateAgentCli(bin, env, places, folders, installs);
  };
  const find = (bin: 'claude' | 'codex' | 'agy'): string | undefined => locate(bin)?.path;
  const canRun = (bin: 'claude' | 'codex'): boolean => canRunAgentCli(locate(bin), unstartable);
  const run = (bin: 'claude' | 'codex', args: readonly string[]): Promise<{ code: number; out: string }> => {
    const cli = locate(bin);
    if (cli === undefined) return Promise.resolve({ code: 127, out: '' });
    const argv = cliArgs(bin, args, isScratch);
    if (argv === undefined) return Promise.resolve({ code: 0, out: '' });
    return runAgentCli(cli.path, argv, { cwd: places.home, env: childEnv(env, places), timeoutMs: CLI_TIMEOUT_MS }).then(({ code, out, err, error }) => {
      if (isRefusedStart(error)) unstartable.add(cli.path);
      if (code !== 0) logger.warn('agent app cli failed', { bin, command: args.slice(0, 2).join(' '), code, ...(error === undefined ? {} : { error }), ...agentCliFacts(cli, places, env), stderr: signInOutputTail(err, places.home) });
      return { code, out };
    });
  };
  return {
    places,
    hostedUrl: relayOf()?.serverUrl(),
    localUrl: localServer?.url,
    ...(startup.phase === 'failed' ? { localServerFailure: startup.failure } : {}),
    signIns: localSignInsOf(localServer?.auth),
    hasTerminal: (id) => terminalSignIns(process.platform, devSwitches.noPty === '1').includes(id),
    find,
    canRun,
    hasApp: (bundle) => hasAgentApp(bundle, folders, installs),
    shownCommand: (bin, args) => {
      const path = find(bin);
      return [path === undefined || pathExecutable(bin, env) === path ? bin : path, ...(cliArgs(bin, args, isScratch) ?? args)];
    },
    run,
    startSignIn: (id, bin, args, { answers }) => {
      stopSignIn(id);
      const located = locate(bin);
      if (located === undefined) return { exited: Promise.resolve(127) };
      const argv = cliArgs(bin, args, isScratch);
      if (argv === undefined) return { exited: Promise.resolve(0) };
      const facts = agentCliFacts(located, places, env);
      const server = localServer;
      const options = { cwd: places.home, env: childEnv(env, places) };
      let child: SignInChild;
      try {
        child = answers ? spawnTerminalSignIn(located.path, argv, options) : spawnSignIn(located.path, argv, options);
      } catch (error) {
        logger.warn('agent app sign-in did not start', { app: id, error: error instanceof Error ? error.message : 'unknown', code: startError(error), ...facts });
        if (isRefusedStart(startError(error))) unstartable.add(located.path);
        child = failedSignIn(error);
      }
      child.once('error', (error) => {
        if (isRefusedStart(startError(error))) unstartable.add(located.path);
      });
      const command = args.slice(0, 2).join(' ');
      if (!answers || server === undefined) return { exited: signIns.start(id, child, command, undefined, undefined, facts) };
      const origin = new URL(server.url).origin;
      return { exited: signIns.start(id, child, command, answerPrinted(id, server, child), (output) => authorizeUrlIn(output, origin) !== undefined, facts) };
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
  relayOf = relay;
  provideOnlookAddresses(() => [localServerNow()?.url, relayOf()?.serverUrl()]);
  app.on('will-quit', () => {
    for (const id of AGENT_APP_IDS) stopSignIn(id);
  });
  handle(IPC_INVOKE.agentAppsList, async () => {
    const host = await agentAppHost();
    return {
      rows: AGENT_APP_IDS.map((id) => agentAppRow(host, id)),
      connectionFile: join(stateRoot(), 'mcp.json'),
      ...(host.hostedUrl === undefined ? {} : { hostedUrl: host.hostedUrl }),
      ...(host.localUrl === undefined ? {} : { localUrl: host.localUrl }),
      ...(host.localServerFailure === undefined ? {} : { localServerFailure: host.localServerFailure }),
    };
  });
  handle(IPC_INVOKE.agentSignInsList, () => agentSignIns(localServerNow()?.auth));
  handle(IPC_INVOKE.agentSignInsRevoke, (_event, clientId) => {
    if (typeof clientId !== 'string') throw new Error('unknown sign-in');
    const isRevoked = localServerNow()?.auth.revoke(clientId) ?? false;
    logger.info('agent app access removed', { app: appOfClient(clientId) ?? 'other', ok: isRevoked });
    return isRevoked;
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
}
