import { readFileSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { removeAtomicFile, writeAtomicFile, writeAtomicFileAsync } from '../fs-atomic.js';

export interface StateFileFormat {
  inline?: boolean;
  versionKey?: 'version' | 'schemaVersion';
  durable?: boolean;
  pretty?: boolean;
}

const versions = new Map<string, { stamp: string; version: number }>();
const versionKey = (path: string, format: StateFileFormat): string => `${path}\0${format.versionKey ?? 'version'}`;

function rememberVersion(key: string, stamp: string, version: number): void {
  versions.delete(key);
  if (versions.size >= 2_048) {
    const oldest = versions.keys().next().value;
    if (oldest !== undefined) versions.delete(oldest);
  }
  versions.set(key, { stamp, version });
}

const stampOf = (info: { ino: number; size: number; mtimeMs: number; ctimeMs: number }): string => `${String(info.ino)}:${String(info.size)}:${String(info.mtimeMs)}:${String(info.ctimeMs)}`;
const fileStamp = (path: string): string => stampOf(statSync(path));

export function stateFileStamp(path: string): string | undefined {
  try {
    return fileStamp(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export type StateFileRead =
  | { kind: 'missing' }
  | { kind: 'future'; version: number; data: unknown }
  | { kind: 'data'; version: number; data: unknown };

export function decodeStateFile(parsed: unknown, supportedVersion: number, format: StateFileFormat = {}): Exclude<StateFileRead, { kind: 'missing' }> {
  const record = typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : undefined;
  const rawVersion = record?.[format.versionKey ?? 'version'];
  const version = typeof rawVersion === 'number' ? rawVersion : 0;
  const data = record !== undefined && !format.inline && 'data' in record && typeof rawVersion === 'number' ? record['data'] : parsed;
  if (version > supportedVersion) return { kind: 'future', version, data };
  return { kind: 'data', version, data };
}

export function readStateFile(path: string, supportedVersion: number, format: StateFileFormat = {}): StateFileRead {
  let raw: string;
  let stamp: string;
  try {
    stamp = fileStamp(path);
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
    throw error;
  }
  const saved = decodeStateFile(JSON.parse(raw) as unknown, supportedVersion, format);
  rememberVersion(versionKey(path, format), stamp, saved.version);
  return saved;
}

export function canWriteStateFile(path: string, supportedVersion: number, format: StateFileFormat = {}): boolean {
  try {
    const cached = versions.get(versionKey(path, format));
    if (cached !== undefined && cached.stamp === fileStamp(path)) return cached.version <= supportedVersion;
    return readStateFile(path, supportedVersion, format).kind !== 'future';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    if (error instanceof SyntaxError) return true;
    throw error;
  }
}

export function encodeStateFile(version: number, data: unknown, format: StateFileFormat = {}): string {
  const value = format.inline ? { ...data as Record<string, unknown>, [format.versionKey ?? 'version']: version } : { version, data };
  return `${JSON.stringify(value, null, format.pretty === true ? 2 : undefined)}\n`;
}

export function writeStateFile(path: string, version: number, data: unknown, format: StateFileFormat = {}): boolean {
  if (!canWriteStateFile(path, version, format)) return false;
  writeAtomicFile(path, encodeStateFile(version, data, format), { mode: 0o600, durable: format.durable });
  rememberVersion(versionKey(path, format), fileStamp(path), version);
  return true;
}

export async function writeStateFileAsync(path: string, version: number, data: unknown, format: StateFileFormat = {}, signal?: AbortSignal): Promise<boolean> {
  const key = versionKey(path, format);
  try {
    const stamp = stampOf(await stat(path));
    let guard = versions.get(key);
    if (guard === undefined || guard.stamp !== stamp) {
      const saved = decodeStateFile(JSON.parse(await readFile(path, 'utf8')) as unknown, version, format);
      guard = { stamp, version: saved.version };
      rememberVersion(key, guard.stamp, guard.version);
    }
    if (guard.version > version) return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  await writeAtomicFileAsync(path, encodeStateFile(version, data, format), { mode: 0o600, durable: format.durable, signal });
  rememberVersion(key, stampOf(await stat(path)), version);
  return true;
}

export function eraseStateFile(path: string, version: number, format: StateFileFormat = {}): boolean {
  if (!canWriteStateFile(path, version, format)) return false;
  removeAtomicFile(path);
  versions.delete(`${path}\0version`);
  versions.delete(`${path}\0schemaVersion`);
  return true;
}
