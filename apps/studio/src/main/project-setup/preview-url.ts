import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { normalizePreviewUrl, type PreviewClaim, type ProjectSetupDefinition, type VersionedProjectSetup } from '@studio/events';
import { MANAGERS } from '../install/detect.js';
import { isEnvAssignment, tokenize } from '../lib/shell-command.js';
import { substitutePort } from './command.js';
import { containedPath } from './state.js';

type SetupServer = Pick<ProjectSetupDefinition['servers'][number], 'cwd' | 'start' | 'previewUrl'>;
type Package = { scripts?: Record<string, unknown>; portless?: unknown };

function commandWords(command: string, port: number): string[] | null {
  command = substitutePort(command, port);
  if (command.length > 65536 || /[^\w\s@%+=:,./'"-]|[\u0000-\u001f\u007f]/.test(command)) return null;
  const words = command.match(/'[^']*'|"[^"]*"|[^\s'"]+/g);
  if (!words || words.join(' ') !== command.trim().replace(/ +/g, ' ')) return null;
  const tokens = tokenize(command);
  return tokens[0] !== undefined && !isEnvAssignment(tokens[0]) ? tokens : null;
}

function portlessUrl(words: string[]): string | null {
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
      else return null;
    }
    if (!noWorktree && !emptyPrefix) return null;
  } else {
    while (words[offset]?.startsWith('--')) {
      const option = words[offset++];
      if (option === '--no-worktree' || option === '--no-stdin' || option === '--quiet') continue;
      if (option === '--app-port' && /^\d{1,5}$/.test(words[offset] ?? '') && Number(words[offset]) > 0 && Number(words[offset]) <= 65535) { offset++; continue; }
      if (option?.startsWith('--app-port=') && /^\d{1,5}$/.test(option.slice(11)) && Number(option.slice(11)) > 0 && Number(option.slice(11)) <= 65535) continue;
      return null;
    }
  }
  if (!name || ['proxy', 'get', 'list', 'alias', 'remove', 'trust', 'env', 'help', 'version', 'localhost'].includes(name) || name.endsWith('.localhost') || name.length > 243 ||
    !name.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
  const child = words[offset];
  if (!child || !/^[a-zA-Z0-9_./-]+$/.test(child) || child.startsWith('-') || child === 'env') return null;
  if (words.slice(offset + 1).some((word) => /^(?:PORTLESS(?:_|=)|--(?:name|prefix|tld|https|http|proxy|config|no-worktree)(?:[=-]|$))/.test(word))) return null;
  return normalizePreviewUrl(`https://${name}.localhost`);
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

type CapturedFile = {
  path: string;
  realpath: string;
  kind: 'missing' | 'file' | 'other' | 'oversized';
  content?: string;
};

type CapturedFolder = {
  path: string;
  package: CapturedFile;
  configs: CapturedFile[];
};

type CapturedProject = {
  base: string;
  folder: string;
  serverPath: string;
  ancestry: CapturedFolder[];
};

function captureFile(root: string, path: string, content: boolean): CapturedFile {
  const target = containedPath(root, path);
  let existing = target;
  while (true) {
    try {
      lstatSync(existing);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = dirname(existing);
      if (parent === existing) throw error;
      existing = parent;
    }
  }
  const realpath = realpathSync(existing);
  if (existing !== target) return { path: target, realpath, kind: 'missing' };
  const stats = statSync(target);
  if (!stats.isFile()) return { path: target, realpath, kind: 'other' };
  if (content && stats.size > 1048576) return { path: target, realpath, kind: 'oversized' };
  return { path: target, realpath, kind: 'file', ...(content ? { content: readFileSync(target, 'utf8') } : {}) };
}

function captureProject(root: string, server: SetupServer): CapturedProject {
  const serverPath = containedPath(root, server.cwd);
  const folder = realpathSync(serverPath);
  if (!statSync(folder).isDirectory()) throw new Error('Invalid server folder');
  const base = containedPath(root, '.');
  const ancestry: CapturedFolder[] = [];
  let current = folder;
  while (true) {
    const path = relative(base, current);
    ancestry.push({
      path: current,
      package: captureFile(root, join(path, 'package.json'), true),
      configs: ['portless.json', '.config/portless.json'].map((config) => captureFile(root, join(path, config), false)),
    });
    if (current === base) break;
    const parent = dirname(current);
    if (parent === current) throw new Error('Invalid project ancestry');
    current = parent;
  }
  return { base, folder, serverPath, ancestry };
}

function capturedPackage(file: CapturedFile): Package | null {
  if (file.kind === 'missing') return {};
  if (file.kind !== 'file' || file.content === undefined) return null;
  const value: unknown = JSON.parse(file.content);
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function detectedUrl(project: CapturedProject, server: SetupServer, port: number): string | undefined {
  let pkg: Package | null = null;
  for (const [index, folder] of project.ancestry.entries()) {
    const candidate = capturedPackage(folder.package);
    if (candidate === null || candidate.portless !== undefined || folder.configs.some((config) => config.kind !== 'missing')) return undefined;
    if (index === 0) pkg = candidate;
  }
  let command = server.start;
  const visited = new Set<string>();
  for (let depth = 0; depth < 8; depth++) {
    const words = commandWords(command, port);
    if (!words) return undefined;
    if (words[0] === 'portless') return portlessUrl(words) ?? undefined;
    if (!MANAGERS.has(words[0]!)) return undefined;
    const script = words[1] === 'run' ? words[2] : words[0] === 'npm' ? undefined : words[1];
    if (!script || script.startsWith('-') || words.length !== (words[1] === 'run' ? 3 : 2) || visited.has(script)) return undefined;
    if (words[1] !== 'run' && ['add', 'build', 'create', 'dlx', 'exec', 'help', 'init', 'install', 'link', 'publish', 'remove', 'test', 'update', 'version', 'x'].includes(script)) return undefined;
    visited.add(script);
    const next = Object.hasOwn(pkg?.scripts ?? {}, script) ? pkg?.scripts?.[script] : undefined;
    if (typeof next !== 'string') return undefined;
    command = next;
  }
  return undefined;
}

function serverFor(root: string, saved: VersionedProjectSetup | null, port: number, folder?: string): { server?: SetupServer; reportedFolder?: string } {
  const servers = saved?.definition.servers ?? [];
  if (folder === undefined) return { server: servers.find((server) => server.port === port) };
  const target = realpathSync(resolve(root, folder));
  return {
    server: servers.find((server) => server.port === port && realpathSync(containedPath(root, server.cwd)) === target),
    reportedFolder: target,
  };
}

export function createPreviewResolver() {
  let cached: { root: string; key: string; claim: PreviewClaim } | undefined;
  return {
    resolve(root: string, saved: VersionedProjectSetup | null, port: number, env: NodeJS.ProcessEnv | undefined, folder?: string): PreviewClaim {
      const fallback: PreviewClaim = { kind: 'port', port };
      try {
        const { server, reportedFolder } = serverFor(root, saved, port, folder);
        if (!server) {
          cached = undefined;
          return fallback;
        }
        if (server.previewUrl !== undefined) {
          cached = undefined;
          const url = normalizePreviewUrl(server.previewUrl);
          return url ? { kind: 'manual', port, url } : fallback;
        }
        const proxy = env === undefined ? null : Object.keys(env)
          .filter((name) => name === 'PORTLESS' || name.startsWith('PORTLESS_'))
          .sort().map((name) => [name, env[name] ?? null]);
        if (proxy?.length !== 0 || !pathOnlyPreparation(saved?.definition.prepare ?? '')) {
          cached = undefined;
          return fallback;
        }
        const project = captureProject(root, server);
        const key = JSON.stringify({ root, saved, port, folder, reportedFolder, proxy, project });
        if (cached?.key === key) return { ...cached.claim };
        const url = detectedUrl(project, server, port);
        const claim: PreviewClaim = url ? { kind: 'detected', port, url } : fallback;
        cached = { root, key, claim };
        return { ...claim };
      } catch {
        cached = undefined;
        return fallback;
      }
    },
    forget(root: string): void {
      if (cached?.root === root) cached = undefined;
    },
    clear(): void {
      cached = undefined;
    },
  };
}
