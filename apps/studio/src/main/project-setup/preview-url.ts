import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { normalizePreviewUrl, type PreviewClaim, type VersionedProjectSetup } from '@studio/events';
import { MANAGERS } from '../install/detect.js';
import { isEnvAssignment, tokenize } from '../lib/shell-command.js';
import { substitutePort } from './command.js';
import { containedPath } from './state.js';

type Package = { scripts?: Record<string, unknown>; portless?: unknown };

function commandWords(command: string, port: number): string[] | null {
  command = substitutePort(command, port);
  if (command.length > 65536 || /[^\w\s@%+=:,./'"-]|[\u0000-\u001f\u007f]/.test(command)) return null;
  let quote: string | undefined;
  for (const character of command) {
    if (character === quote) quote = undefined;
    else if (quote === undefined && (character === "'" || character === '"')) quote = character;
  }
  if (quote !== undefined) return null;
  const words = tokenize(command);
  return words[0] !== undefined && !isEnvAssignment(words[0]) ? words : null;
}

export function previewDetectionCandidate(server: VersionedProjectSetup['definition']['servers'][number]): boolean {
  if (server.previewUrl !== undefined) return false;
  const words = commandWords(server.start, server.port);
  return words !== null && (words[0] === 'portless' || MANAGERS.has(words[0]!));
}

function portlessName(words: string[], port: number): string | undefined {
  let name: string | undefined = words[1];
  let offset = 2;
  if (name === 'run') {
    name = undefined;
    let noWorktree = false;
    let emptyPrefix = false;
    while (words[offset]?.startsWith('--')) {
      const option = words[offset++];
      if (option === '--no-worktree' && !noWorktree) noWorktree = true;
      else if (option === '--name' && name === undefined) name = words[offset++];
      else if (option?.startsWith('--name=') && name === undefined) name = option.slice('--name='.length);
      else if (option === '--prefix' && !emptyPrefix && words[offset] === '') { emptyPrefix = true; offset++; }
      else if (option === '--prefix=' && !emptyPrefix) emptyPrefix = true;
      else return undefined;
    }
    if (!noWorktree && !emptyPrefix) return undefined;
  } else {
    while (words[offset]?.startsWith('--')) {
      const option = words[offset++];
      if (option === '--no-worktree' || option === '--no-stdin' || option === '--quiet') continue;
      const appPort = option === '--app-port' ? words[offset++] : option?.startsWith('--app-port=') ? option.slice(11) : undefined;
      if (appPort !== undefined && /^\d{1,5}$/.test(appPort) && Number(appPort) === port) continue;
      return undefined;
    }
  }
  if (!name || ['proxy', 'get', 'list', 'alias', 'remove', 'trust', 'env', 'help', 'version', 'localhost', 'clean', 'prune', 'doctor', 'hosts', 'service', 'mcp', 'compose', 'completion'].includes(name) || name.endsWith('.localhost') || name.length > 243 ||
    !name.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return undefined;
  const child = words[offset];
  if (!child || !/^[a-zA-Z0-9_./-]+$/.test(child) || child.startsWith('-') || child === 'env') return undefined;
  if (words.slice(offset + 1).some((word) => /^(?:PORTLESS(?:_|=)|--(?:name|prefix|tld|https|http|proxy|config|no-worktree)(?:[=-]|$))/.test(word))) return undefined;
  return name;
}

function pathOnlyPreparation(prepare: string): boolean {
  if (prepare.length > 65536) return false;
  const command = prepare.trim();
  if (command === '') return true;
  const prefix = 'export PATH=';
  if (!command.startsWith(prefix)) return false;
  let offset = prefix.length;
  while (offset < command.length) {
    if (command[offset] === "'") {
      offset++;
      while (offset < command.length && command[offset] !== "'") {
        if (command[offset] === '\r' || command[offset] === '\n') return false;
        offset++;
      }
      if (offset === command.length) return false;
      offset++;
    } else if (command.startsWith('"$PATH"', offset)) {
      offset += '"$PATH"'.length;
    } else {
      const start = offset;
      while (offset < command.length && /[a-zA-Z0-9_./+-]/.test(command[offset]!)) offset++;
      if (offset === start) return false;
    }
    if (offset === command.length) return true;
    if (command[offset] !== ':') return false;
    offset++;
  }
  return false;
}

function fileText(root: string, path: string, limit = 65536): string | undefined {
  const target = containedPath(root, path);
  let info;
  try {
    info = statSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (!info.isFile() || info.size > limit) throw new Error('Invalid preview configuration');
  return readFileSync(target, 'utf8');
}

function projectPackage(root: string, folder: string): Package | undefined {
  const base = realpathSync(root);
  let pkg: Package | undefined;
  let current = folder;
  while (true) {
    const path = relative(base, current);
    const text = fileText(root, join(path, 'package.json'), 1048576);
    const value: unknown = text === undefined ? {} : JSON.parse(text);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const candidate = value as Package;
    if (candidate.portless !== undefined || fileText(root, join(path, 'portless.json')) !== undefined || fileText(root, join(path, '.config/portless.json')) !== undefined) return undefined;
    if (current === folder) pkg = candidate;
    if (current === base) return pkg;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function detectedName(words: string[], pkg: Package, port: number): string | undefined {
  const visited = new Set<string>();
  for (let depth = 0; depth < 8; depth++) {
    if (words[0] === 'portless') return portlessName(words, port);
    if (!MANAGERS.has(words[0]!)) return undefined;
    const script = words[1] === 'run' ? words[2] : words[0] === 'npm' ? undefined : words[1];
    if (!script || script.startsWith('-') || words.length !== (words[1] === 'run' ? 3 : 2) || visited.has(script)) return undefined;
    if (words[1] !== 'run' && ['add', 'build', 'create', 'dlx', 'exec', 'help', 'init', 'install', 'link', 'publish', 'remove', 'test', 'update', 'version', 'x'].includes(script)) return undefined;
    visited.add(script);
    const next = Object.hasOwn(pkg.scripts ?? {}, script) ? pkg.scripts?.[script] : undefined;
    if (typeof next !== 'string') return undefined;
    const parsed = commandWords(next, port);
    if (!parsed) return undefined;
    words = parsed;
  }
  return undefined;
}

export function previewStateDirectory(env: NodeJS.ProcessEnv | undefined): string | undefined {
  if (env === undefined) return undefined;
  const state = env.PORTLESS_STATE_DIR || (env.HOME && env.SUDO_USER === undefined ? join(env.HOME, '.portless') : undefined);
  return state && isAbsolute(state) ? resolve(state) : undefined;
}

function proxyUrl(name: string, env: NodeJS.ProcessEnv, folder: string, appPort: number): string | undefined {
  const state = previewStateDirectory(env);
  if (state === undefined) return undefined;
  const port = fileText(state, 'proxy.port')?.trim();
  if (!port || !/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) return undefined;
  const pid = fileText(state, 'proxy.pid')?.trim();
  if (!pid || !/^\d+$/.test(pid) || !Number.isSafeInteger(Number(pid)) || Number(pid) < 1) return undefined;
  process.kill(Number(pid), 0);
  const tls = fileText(state, 'proxy.tls') !== undefined;
  const multiple = fileText(state, 'proxy.tlds');
  const legacy = multiple === undefined ? fileText(state, 'proxy.tld') : undefined;
  const suffixes: unknown = multiple === undefined ? [legacy === undefined ? 'localhost' : legacy.trim()] : multiple.trim().startsWith('[') ? JSON.parse(multiple) : multiple.trim().split(/[\n,]/).map((value) => value.trim()).filter(Boolean);
  if (!Array.isArray(suffixes) || suffixes.length === 0 || !suffixes.every((value) => typeof value === 'string' && value.length <= 253 && value.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))) return undefined;
  const hostname = `${name}.${suffixes[0]}`;
  const text = fileText(state, 'routes.json', 1048576);
  const routes: unknown = text === undefined ? [] : JSON.parse(text);
  if (!Array.isArray(routes)) return undefined;
  const matches = routes.filter((route: unknown): route is Record<string, unknown> => route !== null && typeof route === 'object' && 'hostname' in route && route.hostname === hostname);
  if (matches.length > 1) return undefined;
  const route = matches[0];
  if (route !== undefined) {
    if (route.port !== appPort || typeof route.cwd !== 'string' || !isAbsolute(route.cwd) || realpathSync(route.cwd) !== folder ||
      route.retired !== undefined || route.upstream !== undefined || typeof route.pid !== 'number' || !Number.isSafeInteger(route.pid) || route.pid < 1) return undefined;
    process.kill(route.pid, 0);
  }
  return normalizePreviewUrl(`${tls ? 'https' : 'http'}://${hostname}:${port}`) ?? undefined;
}

export function createPreviewResolver() {
  return {
    resolve(root: string, saved: VersionedProjectSetup | null, port: number, env: NodeJS.ProcessEnv | undefined, folder = '.'): PreviewClaim {
      const fallback: PreviewClaim = { kind: 'port', port };
      const server = saved?.definition.servers.find((candidate) => candidate.port === port);
      if (!server) return fallback;
      try {
        const words = server.previewUrl === undefined ? commandWords(server.start, port) : null;
        if (server.previewUrl === undefined && (!words || (words[0] !== 'portless' && !MANAGERS.has(words[0]!)) || env === undefined ||
          env.PORTLESS !== undefined || env.PORTLESS_PREFIX !== undefined || env.PORTLESS_TLD !== undefined || env.PORTLESS_HTTPS !== undefined || env.PORTLESS_PORT !== undefined ||
          env.PORTLESS_LAN !== undefined || env.PORTLESS_LAN_IP !== undefined || env.PORTLESS_UNPRIVILEGED !== undefined || env.PORTLESS_BIND_ALL !== undefined || env.PORTLESS_APP_PORT !== undefined ||
          !pathOnlyPreparation(saved?.definition.prepare ?? ''))) return fallback;
        const base = realpathSync(root);
        const target = realpathSync(resolve(base, folder));
        const step = relative(base, target);
        if (step === '..' || step.startsWith('../') || isAbsolute(step) || !statSync(target).isDirectory() || realpathSync(containedPath(root, server.cwd)) !== target) return fallback;
        if (server.previewUrl !== undefined) {
          const url = normalizePreviewUrl(server.previewUrl);
          return url === null ? fallback : { kind: 'manual', port, url };
        }
        const pkg = projectPackage(root, target);
        const name = pkg && words ? detectedName(words, pkg, port) : undefined;
        const url = name && env ? proxyUrl(name, env, target, port) : undefined;
        return url ? { kind: 'detected', port, url } : fallback;
      } catch {
        return fallback;
      }
    },
  };
}
