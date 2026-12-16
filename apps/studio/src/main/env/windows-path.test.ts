import { describe, expect, test } from 'bun:test';
import { expandWindowsVariables, parseRegistryPath, registryPathReader, withCurrentWindowsPath, withRegistryPath } from './windows-path.js';

const MACHINE = '%SystemRoot%\\system32;C:\\Program Files\\nodejs\\';
const USER = 'C:\\Users\\Zoë\\.local\\bin;%USERPROFILE%\\AppData\\Roaming\\npm;%PNPM_HOME%';

function regOutput(page: string, user: string | null = USER): string {
  return [
    `Active code page: ${page}`,
    '',
    'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
    `    Path    REG_EXPAND_SZ    ${MACHINE}`,
    '',
    ...(user === null ? [] : ['', 'HKEY_CURRENT_USER\\Environment', `    Path    REG_EXPAND_SZ    ${user}`, '']),
  ].join('\r\n');
}

describe('the Path Windows has now, read from the registry', () => {
  test('reads the machine and the user Path from reg.exe’s output', () => {
    expect(parseRegistryPath(regOutput('65001'))).toEqual({ machine: MACHINE, user: USER });
  });

  test('a person with no Path of their own still gets the machine’s', () => {
    expect(parseRegistryPath(regOutput('65001', null))).toEqual({ machine: MACHINE });
  });

  test('nothing is read when the console never switched to UTF-8, since reg.exe then writes a non-ASCII name as `?`', () => {
    expect(parseRegistryPath(regOutput('437', USER.replace('Zoë', 'Zo?')))).toBeUndefined();
    expect(parseRegistryPath(['', 'HKEY_CURRENT_USER\\Environment', `    Path    REG_EXPAND_SZ    ${USER}`].join('\r\n'))).toBeUndefined();
  });

  test('a value that still came back mangled is not used, so no folder is searched under a broken name', () => {
    expect(parseRegistryPath(regOutput('65001', USER.replace('Zoë', 'Zo\uFFFD')))).toEqual({ machine: MACHINE });
  });

  test('expands variables in any case and leaves an unset one as written, as Windows does', () => {
    expect(expandWindowsVariables('%systemroot%\\x;%NOPE%\\y', { SYSTEMROOT: 'C:\\Windows' })).toBe('C:\\Windows\\x;%NOPE%\\y');
  });
});

describe('the PATH Onlook searches for agent apps', () => {
  const env = { PATH: 'C:\\Windows\\system32;C:\\Program Files\\nodejs', SYSTEMROOT: 'C:\\Windows', USERPROFILE: 'C:\\Users\\Zoë' };
  const registry = { machine: MACHINE, user: USER };

  test('adds a folder installed since launch, after the launch PATH, so a program installed while Onlook is open is found', () => {
    expect(withRegistryPath(env, registry)['PATH']).toBe([
      'C:\\Windows\\system32',
      'C:\\Program Files\\nodejs',
      'C:\\Users\\Zoë\\.local\\bin',
      'C:\\Users\\Zoë\\AppData\\Roaming\\npm',
      '%PNPM_HOME%',
    ].join(';'));
  });

  test('changes nothing when the launch PATH already holds every folder, whatever its case or trailing slash', () => {
    const current = { ...env, PATH: 'c:\\windows\\SYSTEM32\\;C:\\Program Files\\nodejs\\;C:\\Users\\Zoë\\.local\\bin;C:\\Users\\Zoë\\AppData\\Roaming\\npm;%PNPM_HOME%' };
    expect(withRegistryPath(current, registry)).toBe(current);
  });

  test('keeps the launch PATH when the registry cannot be read', async () => {
    expect(await withCurrentWindowsPath(env, () => Promise.resolve(undefined))).toBe(env);
    const failing = registryPathReader({ read: () => Promise.reject(new Error('reg.exe blocked')) });
    expect(await withCurrentWindowsPath(env, failing)).toBe(env);
  });

  test('requests made together share one registry read, and a later one reads again', async () => {
    let clock = 0;
    let reads = 0;
    const reader = registryPathReader({ read: () => { reads += 1; return Promise.resolve(regOutput('65001')); }, now: () => clock, keptMs: 5_000 });
    await Promise.all([reader(), reader(), reader()]);
    clock = 4_999;
    await reader();
    expect(reads).toBe(1);
    clock = 5_000;
    expect(await reader()).toEqual(registry);
    expect(reads).toBe(2);
  });
});
