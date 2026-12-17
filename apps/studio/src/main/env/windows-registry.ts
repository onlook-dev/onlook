import { execFile } from 'node:child_process';
import { dirname } from 'node:path';
import { systemExecutable } from './platform.js';

const UTF8_PAGE = '65001';
const READ_TIMEOUT_MS = 2_000;

/** Each query is the arguments after `reg query`, run in turn in one console; a missing key or value only empties its own answer. */
export function runRegistryQueries(queries: readonly string[]): Promise<string | undefined> {
  const chcp = systemExecutable('chcp.com');
  const reg = systemExecutable('reg.exe');
  const command = [`"${chcp}" ${UTF8_PAGE}>nul`, `"${chcp}"`, ...queries.map((query) => `"${reg}" query ${query}`)].join(' & ');
  const cmd = systemExecutable('cmd.exe');
  return new Promise((resolve) => {
    execFile(cmd, ['/d', '/s', '/c', `"${command}"`], {
      cwd: dirname(cmd),
      encoding: 'utf8',
      timeout: READ_TIMEOUT_MS,
      windowsHide: true,
      windowsVerbatimArguments: true,
    }, (_error, stdout) => resolve(stdout === '' ? undefined : stdout));
  });
}

/** reg.exe writes in the console's code page, so the bare `chcp` before it must have printed UTF-8; in any other page a non-ASCII name comes back as `?` or a replacement character. */
export function isUtf8Output(output: string): boolean {
  const lines = output.split(/\r?\n/);
  const firstKey = lines.findIndex((line) => /^HKEY_/i.test(line));
  return (firstKey === -1 ? lines : lines.slice(0, firstKey)).some((line) => new RegExp(`\\b${UTF8_PAGE}\\b`).test(line));
}

export interface RegistryValue {
  key: string;
  name: string;
  value: string;
}

/** The keys reg.exe printed, in order, and every string value under them; a value still holding a replacement character is left out. */
export function registryEntries(output: string): { keys: string[]; values: RegistryValue[] } {
  const keys: string[] = [];
  const values: RegistryValue[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (/^HKEY_/i.test(line)) {
      keys.push(line.trim());
      continue;
    }
    const match = /^ {4}(.+?) {4}REG_(?:EXPAND_)?SZ {4}(.*)$/.exec(line);
    const key = keys.at(-1);
    if (match === null || key === undefined || match[2]!.includes('\uFFFD')) continue;
    values.push({ key, name: match[1]!, value: match[2]! });
  }
  return { keys, values };
}

/** One reading answers every request for a few seconds, so requests made together share one reg.exe run and a stalled one holds up only that window. */
export function keptReading<T>(read: () => Promise<T | undefined>, options: { now?: () => number; keptMs?: number } = {}): () => Promise<T | undefined> {
  const now = options.now ?? Date.now;
  const keptMs = options.keptMs ?? 5_000;
  let last: { at: number; reading: Promise<T | undefined> } | undefined;
  return () => {
    if (last === undefined || now() - last.at >= keptMs) last = { at: now(), reading: read().catch(() => undefined) };
    return last.reading;
  };
}
