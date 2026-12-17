import { describe, expect, test } from 'bun:test';
import { readWindowsAppInstalls } from './windows-app-installs.js';

const PRODUCT = '121a0be4-63bd-531e-acf8-fc3924c7e984';
const PACKAGES = 'HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages';
const ANTIGRAVITY = 'C:\\Users\\Zoë\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe';
const codexRoot = (version: string): string => `C:\\Program Files\\WindowsApps\\OpenAI.Codex_${version}_x64__2p2nqsd0c76g0`;
const codexExe = (version: string): string => `${codexRoot(version)}\\app\\resources\\codex.exe`;

function output(lines: string[], page = '65001'): string {
  return [`Active code page: ${page}`, '', ...lines, ''].join('\r\n');
}

const uninstall = (icon: string): string[] => [`HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${PRODUCT}`, `    DisplayIcon    REG_SZ    ${icon}`, ''];
const installer = (folder: string): string[] => [`HKEY_CURRENT_USER\\Software\\${PRODUCT}`, `    InstallLocation    REG_SZ    ${folder}`, ''];
const packageKeys = (...versions: string[]): string[] => [...versions.map((version) => `${PACKAGES}\\OpenAI.Codex_${version}_x64__2p2nqsd0c76g0`), `End of search: ${versions.length} match(es) found.`];
const packageRoots = (...versions: string[]): string[] => versions.flatMap((version) => [`${PACKAGES}\\OpenAI.Codex_${version}_x64__2p2nqsd0c76g0`, `    PackageRootFolder    REG_SZ    ${codexRoot(version)}`, '']);

function registry(first: string, second?: string) {
  const asked: string[][] = [];
  const run = (queries: readonly string[]): Promise<string | undefined> => {
    asked.push([...queries]);
    return Promise.resolve(asked.length === 1 ? first : second);
  };
  return { run, asked };
}

const onDisk = (...paths: string[]) => (path: string): boolean => paths.includes(path);

describe('agent apps a person installed on Windows outside the PATH', () => {
  test('the Antigravity app is found from its uninstall entry’s icon', async () => {
    const { run } = registry(output(uninstall(`"${ANTIGRAVITY}",0`)));
    expect(await readWindowsAppInstalls(run, onDisk(ANTIGRAVITY))).toEqual({ antigravity: ANTIGRAVITY });
  });

  test('or from the folder its installer recorded, and not at all once its file is gone', async () => {
    const { run } = registry(output(installer('C:\\Users\\Zoë\\AppData\\Local\\Programs\\antigravity')));
    expect(await readWindowsAppInstalls(run, onDisk(ANTIGRAVITY))).toEqual({ antigravity: ANTIGRAVITY });
    expect(await readWindowsAppInstalls(registry(output(uninstall(`${ANTIGRAVITY},0`))).run, onDisk())).toEqual({});
  });

  test('the Codex app’s own codex.exe is found in its package folder, newest package first', async () => {
    const { run, asked } = registry(output(packageKeys('26.1205.1.0', '26.1212.5555.0')), output(packageRoots('26.1205.1.0', '26.1212.5555.0')));
    expect(await readWindowsAppInstalls(run, onDisk(codexExe('26.1205.1.0'), codexExe('26.1212.5555.0')))).toEqual({ codex: codexExe('26.1212.5555.0') });
    expect(asked[1]).toEqual([`"${PACKAGES}\\OpenAI.Codex_26.1212.5555.0_x64__2p2nqsd0c76g0" /v PackageRootFolder`, `"${PACKAGES}\\OpenAI.Codex_26.1205.1.0_x64__2p2nqsd0c76g0" /v PackageRootFolder`]);
  });

  test('a newest package whose folder is gone gives way to the older one still on disk', async () => {
    const { run } = registry(output(packageKeys('26.1205.1.0', '26.1212.5555.0')), output(packageRoots('26.1205.1.0', '26.1212.5555.0')));
    expect(await readWindowsAppInstalls(run, onDisk(codexExe('26.1205.1.0')))).toEqual({ codex: codexExe('26.1205.1.0') });
  });

  test('a key outside the package list, or with characters no package name has, is never read back', async () => {
    const odd = [`${PACKAGES}\\OpenAI.Codex_26.1.0.0_x64" & calc & "__2p2nqsd0c76g0`, `HKEY_CURRENT_USER\\Elsewhere\\OpenAI.Codex_26.1.0.0_x64__2p2nqsd0c76g0`];
    const { run, asked } = registry(output(odd));
    expect(await readWindowsAppInstalls(run, onDisk())).toEqual({});
    expect(asked).toHaveLength(1);
  });

  test('no Codex package means no second registry read', async () => {
    const { run, asked } = registry(output(uninstall(`"${ANTIGRAVITY}",0`)));
    await readWindowsAppInstalls(run, onDisk(ANTIGRAVITY));
    expect(asked).toHaveLength(1);
  });

  test('nothing is reported when the registry could not be read in UTF-8', async () => {
    expect(await readWindowsAppInstalls(registry(output(uninstall(`"${ANTIGRAVITY}",0`), '437')).run, onDisk(ANTIGRAVITY))).toEqual({});
    expect(await readWindowsAppInstalls(registry(output(packageKeys('26.1212.5555.0')), output(packageRoots('26.1212.5555.0'), '437')).run, onDisk(codexExe('26.1212.5555.0')))).toEqual({});
    expect(await readWindowsAppInstalls(() => Promise.resolve(undefined), onDisk(ANTIGRAVITY))).toEqual({});
  });
});
