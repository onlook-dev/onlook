/** Shared with the protocol handler without a cycle through `store.ts` (ONL-2568). */
import { lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmdirSync, statSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { type ArtifactId, isArtifactId } from '@studio/events';
import { stateRoot } from '../state/root.js';
import { canWriteArtifactIndex } from './state.js';

/** Under `stateRoot()`, never `workspaceRoot()`: project teardown erases that root (ONL-2568). */
function sampleRoots(): { legacy: string; canonical: string } {
  const root = stateRoot();
  return { legacy: join(root, 'artifacts'), canonical: join(root, 'samples') };
}

function statIfPresent(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export function migrateSamplesDirectory(remember: (ids: readonly ArtifactId[]) => void): void {
  const { legacy, canonical } = sampleRoots();
  try {
    if (!statIfPresent(legacy)?.isDirectory() || !canWriteArtifactIndex()) return;
    const target = canonicalDirectory(canonical);
    const entries = readdirSync(legacy, { withFileTypes: true });
    const records = entries.flatMap((entry) => {
      const id = entry.name.replace(/\.previous$/, '');
      return entry.isDirectory() && isArtifactId(id) ? [{ id, name: entry.name }] : [];
    });
    if (target === undefined && entries.length === records.length) {
      renameSync(legacy, canonical);
      return;
    }
    const moves = records.filter(({ id }) => !occupied(canonical, id));
    if (moves.length > 0) {
      mkdirSync(canonical, { recursive: true });
      const ids = [...new Set(moves.map(({ id }) => id))];
      remember(ids);
      const names = new Set(moves.map(({ name }) => name));
      for (const id of ids) moveRecord(legacy, canonical, id, names);
    }
    if (moves.length === entries.length) rmdirSync(legacy);
  } catch { return; }
}

function moveRecord(legacy: string, canonical: string, id: ArtifactId, names: ReadonlySet<string>): void {
  const backup = `${id}.previous`;
  const hasBackup = names.has(backup);
  if (hasBackup) renameSync(join(legacy, backup), join(canonical, backup));
  if (!names.has(id)) return;
  try {
    renameSync(join(legacy, id), join(canonical, id));
  } catch (error) {
    if (hasBackup) renameSync(join(canonical, backup), join(legacy, backup));
    throw error;
  }
}

export function sampleDirectories(): string[] {
  const { legacy, canonical } = sampleRoots();
  const roots: string[] = [];
  try {
    if (legacyDirectory(legacy, canonical) !== undefined) roots.push(legacy);
  } catch { }
  try {
    if (statIfPresent(canonical)?.isDirectory()) roots.push(canonical);
  } catch { }
  return roots;
}

/** Older builds accepted a linked root. Use it in place, unless it already aliases the canonical root. */
function legacyDirectory(legacy: string, canonical: string): string | undefined {
  const stat = statIfPresent(legacy);
  if (stat === undefined) return undefined;
  if (stat.isDirectory()) return legacy;
  if (!stat.isSymbolicLink() || !statSync(legacy).isDirectory()) throw new Error('legacy sample root is not a directory');
  if (statIfPresent(canonical)?.isDirectory() && realpathSync(legacy) === realpathSync(canonical)) return undefined;
  return legacy;
}

function occupied(root: string, id: ArtifactId): boolean {
  const directory = join(root, id);
  return statIfPresent(directory) !== undefined || statIfPresent(`${directory}.previous`) !== undefined;
}

function canonicalDirectory(root: string): Stats | undefined {
  const stat = statIfPresent(root);
  if (stat !== undefined && !stat.isDirectory()) throw new Error('sample root is not a directory');
  return stat;
}

/** New Samples never go into the legacy root or mask an existing record or its recovery copy. */
export function newSampleDirectory(id: ArtifactId): string {
  const { legacy, canonical } = sampleRoots();
  if (!isArtifactId(id)) throw new Error('sample id is unavailable');
  const oldRoot = legacyDirectory(legacy, canonical);
  const target = canonicalDirectory(canonical);
  if ((oldRoot !== undefined && occupied(oldRoot, id)) || (target !== undefined && occupied(canonical, id))) {
    throw new Error('sample id is unavailable');
  }
  if (target === undefined && statIfPresent(legacy)?.isDirectory()) {
    throw new Error('sample directory migration is pending');
  }
  mkdirSync(canonical, { recursive: true });
  return join(canonical, id);
}

export function hasSampleConflict(id: ArtifactId): boolean {
  if (!isArtifactId(id)) return false;
  const { legacy, canonical } = sampleRoots();
  const oldRoot = legacyDirectory(legacy, canonical);
  if (oldRoot === undefined || !occupied(oldRoot, id)) return false;
  try {
    return statIfPresent(canonical)?.isDirectory() === true && occupied(canonical, id);
  } catch {
    return true;
  }
}

/** The grammar gate stands before every path join, so renderer or agent text never reaches one. */
export function artifactDir(id: ArtifactId): string {
  if (!isArtifactId(id)) throw new Error('refusing to compose an artifact path from a malformed id');
  const { legacy, canonical } = sampleRoots();
  const oldRoot = legacyDirectory(legacy, canonical);
  const root = oldRoot !== undefined && occupied(oldRoot, id) ? oldRoot : canonical;
  if (root === canonical) canonicalDirectory(canonical);
  const directory = join(root, id);
  const stat = statIfPresent(directory);
  if (stat !== undefined && !stat.isDirectory()) throw new Error('sample is not a directory');
  return directory;
}

export function artifactManifestPath(id: ArtifactId): string {
  return join(artifactDir(id), 'manifest.json');
}

/** `pagePath` is a manifest-named relative path; the caller still proves containment. */
export function artifactFilePath(id: ArtifactId, relativePath: string): string {
  return join(artifactDir(id), relativePath);
}
