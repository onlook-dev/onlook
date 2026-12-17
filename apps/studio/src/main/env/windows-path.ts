import type { Env } from './shell-env.js';
import { isUtf8Output, keptReading, registryEntries, runRegistryQueries } from './windows-registry.js';

const MACHINE_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment';
const USER_KEY = 'HKCU\\Environment';

export interface RegistryPath {
  machine?: string;
  user?: string;
}

export function readRegistryPathOutput(): Promise<string | undefined> {
  return runRegistryQueries([`"${MACHINE_KEY}" /v Path`, `"${USER_KEY}" /v Path`]);
}

/** Undefined unless reg.exe wrote in UTF-8 (`isUtf8Output`). */
export function parseRegistryPath(output: string): RegistryPath | undefined {
  if (!isUtf8Output(output)) return undefined;
  const found: RegistryPath = {};
  for (const { key, name, value } of registryEntries(output).values) {
    if (name.toUpperCase() !== 'PATH') continue;
    if (/^HKEY_LOCAL_MACHINE\\/i.test(key)) found.machine = value;
    else if (/^HKEY_CURRENT_USER\\/i.test(key)) found.user = value;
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

export function registryPathReader(options: { read?: () => Promise<string | undefined>; now?: () => number; keptMs?: number } = {}) {
  const read = options.read ?? readRegistryPathOutput;
  return keptReading(() => read().then((output) => (output === undefined ? undefined : parseRegistryPath(output))), options);
}

const currentRegistryPath = registryPathReader();

/** A program installed while Onlook is open is on the registry's Path, not the one Onlook launched with; an unreadable registry leaves the launch PATH as it is. */
export async function withCurrentWindowsPath(env: Env, registry: () => Promise<RegistryPath | undefined> = currentRegistryPath): Promise<Env> {
  const found = await registry();
  return found === undefined ? env : withRegistryPath(env, found);
}
