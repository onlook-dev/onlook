import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { normalizePreviewUrl, type ProjectSetupDefinition } from '@studio/events';
import { containedPath } from './state.js';

type SetupServer = Pick<ProjectSetupDefinition['servers'][number], 'cwd' | 'start' | 'previewUrl'>;
type Package = { scripts?: Record<string, unknown>; portless?: unknown };

function readPackage(root: string, folder: string): Package | null {
  const path = containedPath(root, join(relative(containedPath(root, '.'), folder), 'package.json'));
  if (!existsSync(path)) return {};
  const stats = statSync(path);
  if (!stats.isFile() || stats.size > 1048576) return null;
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function commandWords(command: string): string[] | null {
  command = command.replaceAll('{{port}}', '3000');
  if (command.length > 65536 || /[^\w\s@%+=:,./'"-]|[\u0000-\u001f\u007f]/.test(command)) return null;
  const words = command.match(/'[^']*'|"[^"]*"|[^\s'"]+/g);
  if (!words || words.join(' ') !== command.trim().replace(/ +/g, ' ')) return null;
  return words.map((word) => word.startsWith("'") || word.startsWith('"') ? word.slice(1, -1) : word);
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

export function projectPreviewUrl(root: string, server: SetupServer, prepare = ''): string | undefined {
  if (server.previewUrl !== undefined) return normalizePreviewUrl(server.previewUrl) ?? undefined;
  if (!pathOnlyPreparation(prepare)) return undefined;
  if (Object.keys(process.env).some((key) => key === 'PORTLESS' || key.startsWith('PORTLESS_'))) return undefined;
  try {
    const folder = realpathSync(containedPath(root, server.cwd));
    const base = containedPath(root, '.');
    let current = folder;
    let pkg: Package | null = null;
    while (true) {
      const candidate = readPackage(root, current);
      if (candidate === null || candidate.portless !== undefined || existsSync(join(current, 'portless.json')) || existsSync(join(current, '.config/portless.json'))) return undefined;
      if (current === folder) pkg = candidate;
      if (current === base) break;
      const parent = dirname(current);
      if (parent === current) return undefined;
      current = parent;
    }
    let command = server.start;
    const visited = new Set<string>();
    for (let depth = 0; depth < 8; depth++) {
      const words = commandWords(command);
      if (!words) return undefined;
      if (words[0] === 'portless') return portlessUrl(words) ?? undefined;
      if (!['npm', 'pnpm', 'yarn', 'bun'].includes(words[0]!)) return undefined;
      const script = words[1] === 'run' ? words[2] : words[0] === 'npm' ? undefined : words[1];
      if (!script || script.startsWith('-') || words.length !== (words[1] === 'run' ? 3 : 2) || visited.has(script)) return undefined;
      if (words[1] !== 'run' && ['add', 'build', 'create', 'dlx', 'exec', 'help', 'init', 'install', 'link', 'publish', 'remove', 'test', 'update', 'version', 'x'].includes(script)) return undefined;
      visited.add(script);
      const next = Object.hasOwn(pkg?.scripts ?? {}, script) ? pkg?.scripts?.[script] : undefined;
      if (typeof next !== 'string') return undefined;
      command = next;
    }
  } catch {
    return undefined;
  }
  return undefined;
}
