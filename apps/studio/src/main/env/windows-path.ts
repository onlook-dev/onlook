import { execFile } from 'node:child_process';
import { dirname } from 'node:path';
import type { Env } from './shell-env.js';
import { systemExecutable } from './platform.js';

const MACHINE_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment';
const USER_KEY = 'HKCU\\Environment';
const UTF8_PAGE = '65001';
const READ_TIMEOUT_MS = 2_000;
const READING_KEPT_MS = 5_000;

export interface RegistryPath {
  machine?: string;
  user?: string;
}

/** reg.exe writes in the console's code page, so it runs under UTF-8; the bare `chcp` after the switch prints the page that took, which `parseRegistryPath` checks. */
export function readRegistryPathOutput(): Promise<string | undefined> {
  const chcp = systemExecutable('chcp.com');
  const reg = systemExecutable('reg.exe');
  const command = `"${chcp}" ${UTF8_PAGE}>nul & "${chcp}" & "${reg}" query "${MACHINE_KEY}" /v Path & "${reg}" query "${USER_KEY}" /v Path`;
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

/** Undefined unless the console was on UTF-8 before reg.exe wrote: in any other page a non-ASCII folder name comes back as `?` or a replacement character. */
export function parseRegistryPath(output: string): RegistryPath | undefined {
  const lines = output.split(/\r?\n/);
  const firstKey = lines.findIndex((line) => /^HKEY_/i.test(line));
  const before = firstKey === -1 ? lines : lines.slice(0, firstKey);
  if (!before.some((line) => new RegExp(`\\b${UTF8_PAGE}\\b`).test(line))) return undefined;
  const found: RegistryPath = {};
  let place: keyof RegistryPath | undefined;
  for (const line of lines) {
    if (/^HKEY_LOCAL_MACHINE\\/i.test(line)) place = 'machine';
    else if (/^HKEY_CURRENT_USER\\/i.test(line)) place = 'user';
    const value = /^\s+Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/i.exec(line)?.[1];
    if (place !== undefined && value !== undefined && !value.includes('\uFFFD')) found[place] = value;
  }
  return found;
}

/** As Windows does: names are matched in any case, and one that isn't set stays as written. */
export function expandWindowsVariables(value: string, env: Env): string {
  const named = new Map(Object.entries(env).map(([name, variable]) => [name.toUpperCase(), variable]));
  return value.replace(/%([^%;]+)%/g, (written, name: string) => named.get(name.toUpperCase()) ?? written);
}

const folderKey = (folder: string): string => folder.replace(/[\\/]+$/, '').toUpperCase();

/** The launch PATH keeps its order and wins; folders added to the registry since launch come after it, machine before user, as Windows orders them. */
export function withRegistryPath(env: Env, registry: RegistryPath): Env {
  const key = 'PATH' in env ? 'PATH' : 'Path' in env ? 'Path' : 'PATH';
  const launch = (env[key] ?? '').split(';').filter((folder) => folder !== '');
  const seen = new Set(launch.map(folderKey));
  const added: string[] = [];
  for (const value of [registry.machine, registry.user]) {
    if (value === undefined) continue;
    for (const folder of expandWindowsVariables(value, env).split(';')) {
      if (folder === '' || seen.has(folderKey(folder))) continue;
      seen.add(folderKey(folder));
      added.push(folder);
    }
  }
  return added.length === 0 ? env : { ...env, [key]: [...launch, ...added].join(';') };
}

/** One reading answers every request for a few seconds, so requests made together share one reg.exe run and a stalled one holds up only that window. */
export function registryPathReader(options: { read?: () => Promise<string | undefined>; now?: () => number; keptMs?: number } = {}) {
  const read = options.read ?? readRegistryPathOutput;
  const now = options.now ?? Date.now;
  const keptMs = options.keptMs ?? READING_KEPT_MS;
  let last: { at: number; reading: Promise<RegistryPath | undefined> } | undefined;
  return (): Promise<RegistryPath | undefined> => {
    if (last === undefined || now() - last.at >= keptMs) {
      last = { at: now(), reading: read().then((output) => (output === undefined ? undefined : parseRegistryPath(output)), () => undefined) };
    }
    return last.reading;
  };
}

const currentRegistryPath = registryPathReader();

/** A program installed while Onlook is open is on the registry's Path, not the one Onlook launched with; an unreadable registry leaves the launch PATH as it is. */
export async function withCurrentWindowsPath(env: Env, registry: () => Promise<RegistryPath | undefined> = currentRegistryPath): Promise<Env> {
  const found = await registry();
  return found === undefined ? env : withRegistryPath(env, found);
}
