import { constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { writeAtomicFile } from '../fs-atomic.js';

export type JsonObject = Record<string, unknown>;

export type JsonRead = { ok: true; value: JsonObject | undefined } | { ok: false };

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readJsonObject(path: string): JsonRead {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { ok: true, value: undefined } : { ok: false };
  }
  return parseJsonObject(text);
}

function parseJsonObject(text: string): JsonRead {
  if (text.trim() === '') return { ok: true, value: undefined };
  try {
    const value: unknown = JSON.parse(text);
    return isJsonObject(value) ? { ok: true, value } : { ok: false };
  } catch {
    return { ok: false };
  }
}

/** A project file is optional and may not be a regular file. Never wait on a pipe. */
export async function readProjectMcp(path: string, signal: AbortSignal): Promise<JsonObject | undefined> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 1024 * 1024 || signal.aborted) return undefined;
      const read = parseJsonObject(await file.readFile({ encoding: 'utf8', signal }));
      return read.ok ? read.value : undefined;
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

/** Writes through a link to the file it names, so a settings file kept in a dotfiles repository stays linked. */
function writeTarget(path: string): string {
  return existsSync(path) ? realpathSync.native(path) : path;
}

/** `secret` files end at mode 600; any other keeps the mode it had, and a new one starts at 600. */
export function writeText(path: string, text: string, options: { secret: boolean }): void {
  const target = writeTarget(path);
  const mode = options.secret || !existsSync(target) ? 0o600 : statSync(target).mode & 0o777;
  writeAtomicFile(target, text, { mode });
}

export function writeJsonObject(path: string, value: JsonObject, options: { secret: boolean }): void {
  writeText(path, `${JSON.stringify(value, null, 2)}\n`, options);
}

export function child(parent: JsonObject, key: string): JsonObject {
  const value = parent[key];
  return isJsonObject(value) ? value : {};
}

function withList(list: unknown, item: string, present: boolean): string[] | undefined {
  const items = Array.isArray(list) ? list.filter((entry): entry is string => typeof entry === 'string') : [];
  const has = items.includes(item);
  if (has === present) return undefined;
  return present ? [...items, item] : items.filter((entry) => entry !== item);
}

/** Sets or removes a string in the list at `path` inside `root`, creating the objects on the way; undefined when nothing changes. */
export function editList(root: JsonObject, path: readonly string[], item: string, present: boolean): JsonObject | undefined {
  const [head, ...rest] = path;
  if (head === undefined) return undefined;
  if (rest.length === 0) {
    const next = withList(root[head], item, present);
    return next === undefined ? undefined : { ...root, [head]: next };
  }
  const inner = editList(child(root, head), rest, item, present);
  return inner === undefined ? undefined : { ...root, [head]: inner };
}
