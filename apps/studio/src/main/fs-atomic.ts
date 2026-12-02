import { closeSync, constants, fchmodSync, fsyncSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isWindows } from './env/platform.js';
import { mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import type { Dirent } from 'node:fs';

export async function removeAbandonedAtomicFiles(directory: string, filenames: readonly string[]): Promise<void> {
  const prefixes = filenames.map((filename) => `${filename}.`);
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const prefix = prefixes.find((candidate) => entry.name.startsWith(candidate));
    if (prefix === undefined) continue;
    const owner = /^([1-9]\d*)(?:\.[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12})?\.tmp$/.exec(entry.name.slice(prefix.length));
    if (owner === null) continue;
    const pid = Number(owner[1]);
    if (!Number.isSafeInteger(pid) || pid > 2_147_483_647) continue;
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') await rm(join(directory, entry.name), { force: true });
    }
  }
}

export async function writeAtomicFileAsync(
  path: string,
  data: string | Buffer,
  options: { mode?: number; durable?: boolean; signal?: AbortSignal } = {},
): Promise<void> {
  options.signal?.throwIfAborted();
  const directory = dirname(path);
  const created = await mkdir(directory, { recursive: true });
  const temp = `${path}.${String(process.pid)}.${randomUUID()}.tmp`;
  try {
    const file = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, options.mode ?? 0o600);
    try {
      await file.writeFile(data, { signal: options.signal });
      if (options.durable !== false) await file.sync();
    } finally {
      await file.close();
    }
    options.signal?.throwIfAborted();
    await rename(temp, path);
    if (options.durable !== false && !isWindows()) {
      const stop = created === undefined ? directory : dirname(created);
      let parent = directory;
      while (true) {
        const folder = await open(parent, 'r');
        try { await folder.sync(); } finally { await folder.close(); }
        if (parent === stop || parent === dirname(parent)) break;
        parent = dirname(parent);
      }
    }
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

function syncDirectory(path: string): void {
  if (isWindows()) return;
  const descriptor = openSync(path, 'r');
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

export function writeAtomicFile(
  path: string,
  data: string | Buffer,
  options?: { mode?: number; durable?: boolean },
): void {
  const directory = dirname(path);
  const created = mkdirSync(directory, { recursive: true });
  const temp = `${path}.${String(process.pid)}.tmp`;
  const descriptor = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, options?.mode ?? 0o666);
  try {
    try {
      if (options?.mode !== undefined) fchmodSync(descriptor, options.mode);
      writeFileSync(descriptor, data);
      if (options?.durable !== false) fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    renameSync(temp, path);
    if (options?.durable !== false) syncDirectory(directory);
    if (created !== undefined && options?.durable !== false) {
      const stop = dirname(created);
      let parent = dirname(directory);
      while (parent !== directory) {
        syncDirectory(parent);
        if (parent === stop || parent === dirname(parent)) break;
        parent = dirname(parent);
      }
    }
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

export function removeAtomicFile(path: string): void {
  const directory = dirname(path);
  const prefix = `${basename(path)}.`;
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  rmSync(path, { force: true });
  for (const name of names) {
    if (name.startsWith(prefix) && name.endsWith('.tmp') && /^\d+(?:\.[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})?$/.test(name.slice(prefix.length, -4))) {
      rmSync(join(directory, name), { force: true });
    }
  }
  syncDirectory(directory);
}
