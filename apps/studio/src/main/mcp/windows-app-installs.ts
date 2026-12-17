import { existsSync } from 'node:fs';
import { win32 } from 'node:path';
import { isUtf8Output, keptReading, registryEntries, runRegistryQueries } from '../env/windows-registry.js';

/** Antigravity's installer names its keys with this product code (winget `Google.Antigravity`). */
const ANTIGRAVITY_PRODUCT = '121a0be4-63bd-531e-acf8-fc3924c7e984';
const uninstallKey = (hive: 'HKCU' | 'HKLM'): string => `${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${ANTIGRAVITY_PRODUCT}`;
const INSTALLER_KEY = `HKCU\\Software\\${ANTIGRAVITY_PRODUCT}`;
/** A person can read this key but not list `C:\Program Files\WindowsApps`, where Store apps live. */
const PACKAGES_KEY = 'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages';
/** The full key reg.exe prints for a Codex package, in package-name characters only, since the key goes back into a `cmd` line. */
const CODEX_PACKAGE = /^HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\OpenAI\.Codex_(\d+(?:\.\d+)*)_[\w.~-]*__2p2nqsd0c76g0$/i;

export interface WindowsAppInstalls {
  antigravity?: string;
  codex?: string;
}

type Exists = (path: string) => boolean;
type Run = (queries: readonly string[]) => Promise<string | undefined>;

const FIRST_READ = [
  `"${uninstallKey('HKCU')}" /v DisplayIcon`,
  `"${uninstallKey('HKLM')}" /v DisplayIcon`,
  `"${INSTALLER_KEY}" /v InstallLocation`,
  `"${PACKAGES_KEY}" /f OpenAI.Codex_ /k`,
];

/** The Antigravity app from its uninstall entry's icon (`"…\Antigravity.exe",0`), or the folder its installer recorded. */
function antigravityApp(output: string, exists: Exists): string | undefined {
  const candidates = registryEntries(output).values.flatMap(({ name, value }) => {
    if (name === 'DisplayIcon') return [value.replace(/,\s*-?\d+$/, '').replace(/^"(.*)"$/, '$1')];
    if (name === 'InstallLocation' && value !== '') return [win32.join(value, 'Antigravity.exe')];
    return [];
  });
  return candidates.find((path) => /\\Antigravity\.exe$/i.test(path) && exists(path));
}

const versionOf = (key: string): number[] => (CODEX_PACKAGE.exec(key)?.[1] ?? '').split('.').map(Number);

function newerFirst(a: string, b: string): number {
  const left = versionOf(a);
  const right = versionOf(b);
  for (let at = 0; at < Math.max(left.length, right.length); at++) {
    const diff = (right[at] ?? 0) - (left[at] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** Codex app packages registered for this person, newest first. */
function codexPackageKeys(output: string): string[] {
  return registryEntries(output).keys.filter((key) => CODEX_PACKAGE.test(key)).sort(newerFirst);
}

/** The Codex app carries its CLI at `app\resources\codex.exe` in its package folder. */
function codexApp(output: string, packages: readonly string[], exists: Exists): string | undefined {
  const roots = new Map(registryEntries(output).values.filter(({ name }) => name === 'PackageRootFolder').map(({ key, value }) => [key.toUpperCase(), value]));
  return packages
    .map((key) => roots.get(key.toUpperCase()))
    .map((root) => (root === undefined ? undefined : win32.join(root, 'app', 'resources', 'codex.exe')))
    .find((path): path is string => path !== undefined && exists(path));
}

/** Nothing is reported from output that wasn't written in UTF-8. */
export async function readWindowsAppInstalls(run: Run = runRegistryQueries, exists: Exists = existsSync): Promise<WindowsAppInstalls> {
  const first = await run(FIRST_READ);
  if (first === undefined || !isUtf8Output(first)) return {};
  const antigravity = antigravityApp(first, exists);
  const packages = codexPackageKeys(first);
  const second = packages.length === 0 ? undefined : await run(packages.map((key) => `"${key}" /v PackageRootFolder`));
  const codex = second === undefined || !isUtf8Output(second) ? undefined : codexApp(second, packages, exists);
  return { ...(antigravity === undefined ? {} : { antigravity }), ...(codex === undefined ? {} : { codex }) };
}

export const currentWindowsAppInstalls = keptReading(() => readWindowsAppInstalls());
