import { createHash } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

let mapPath: (path: string) => string | undefined = () => undefined;
const canonicalPaths = new Map<string, string>();
const hashes = new Map<string, string>();

function remember(cache: Map<string, string>, key: string, value: string): string {
  if (!cache.has(key) && cache.size >= 4_096) cache.delete(cache.keys().next().value!);
  cache.set(key, value);
  return value;
}

export function setCanonicalPathMapper(mapper: (path: string) => string | undefined): void {
  mapPath = mapper;
  canonicalPaths.clear();
  hashes.clear();
}

export const MAC_ALIAS_PREFIXES = ['/System/Volumes/Data', '/.nofollow'];

/** Node's realpath keeps the data volume's firmlink and `/.nofollow` spellings that Bun's folds; both name the same folder as the plain path. */
function withoutMacAlias(real: string): string {
  if (process.platform !== 'darwin') return real;
  for (const prefix of MAC_ALIAS_PREFIXES) {
    if (!real.startsWith(`${prefix}/`)) continue;
    const plain = real.slice(prefix.length);
    try {
      const [aliased, named] = [statSync(real), statSync(plain)];
      if (aliased.dev === named.dev && aliased.ino === named.ino) return plain;
    } catch {
      return real;
    }
  }
  return real;
}

// `resolve()` alone does not follow symlinks: on macOS `/var` and `/private/var` are two keys for one directory.
export function canonicalPath(path: string): string {
  const mapped = mapPath(path);
  try {
    const real = withoutMacAlias(realpathSync.native(path));
    return mapPath(real) ?? real;
  } catch {
    return mapped ?? resolve(path);
  }
}

/** For a path that may be gone: the folder still there resolves its links, where `canonicalPath` would resolve none. */
export function canonicalPathOfGone(path: string): string {
  const full = resolve(path);
  const parent = dirname(full);
  if (mapPath(path) !== undefined || existsSync(full) || parent === full) return canonicalPath(path);
  return join(canonicalPathOfGone(parent), basename(full));
}

export function canonicalProjectPath(path: string, options: { refresh?: boolean } = {}): string {
  return (!options.refresh ? canonicalPaths.get(path) : undefined) ?? remember(canonicalPaths, path, canonicalPath(path));
}

/** Both spellings one path can key under: the resolved one while it exists, the lexical one once it is gone (ONL-2315). */
export function pathSpellings(path: string): string[] {
  const canonical = canonicalPath(path);
  const lexical = mapPath(path) ?? resolve(path);
  return canonical === lexical ? [canonical] : [canonical, lexical];
}

// The image blob store's id-shape gate is built on 12; changing it orphans every existing blob directory.
export const WORKSPACE_HASH_LEN = 12;

// Not `workspaceTelemetryId()`: that hashes the Workspace's repo identity for telemetry and is shared by every project of one repo.
export function workspaceHash(cwd: string): string {
  const canonical = canonicalProjectPath(cwd);
  return hashes.get(canonical) ?? remember(hashes, canonical, createHash('sha256').update(canonical).digest('hex').slice(0, WORKSPACE_HASH_LEN));
}

export function workspaceHashes(cwd: string): string[] {
  return pathSpellings(cwd).map((spelling) =>
    createHash('sha256').update(spelling).digest('hex').slice(0, WORKSPACE_HASH_LEN));
}
