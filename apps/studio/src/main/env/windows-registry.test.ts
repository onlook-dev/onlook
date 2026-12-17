import { describe, expect, test } from 'bun:test';
import { isUtf8Output, keptReading, registryEntries } from './windows-registry.js';

describe('reading reg.exe’s answers', () => {
  test('a value name with spaces is kept whole, and a value with spaces too', () => {
    const output = ['Active code page: 65001', '', 'HKEY_CURRENT_USER\\Software\\Example', '    Install Location    REG_SZ    C:\\Program Files\\Example', '', 'End of search: 1 match(es) found.'].join('\r\n');
    expect(registryEntries(output)).toEqual({ keys: ['HKEY_CURRENT_USER\\Software\\Example'], values: [{ key: 'HKEY_CURRENT_USER\\Software\\Example', name: 'Install Location', value: 'C:\\Program Files\\Example' }] });
  });

  test('a value that came back with a replacement character is left out', () => {
    expect(registryEntries('HKEY_CURRENT_USER\\X\r\n    Path    REG_SZ    C:\\Zo\uFFFD').values).toEqual([]);
  });

  test('only output the console printed in UTF-8 counts', () => {
    expect(isUtf8Output('Active code page: 65001\r\n\r\nHKEY_CURRENT_USER\\X')).toBe(true);
    expect(isUtf8Output('Active code page: 437\r\n\r\nHKEY_CURRENT_USER\\X\r\n    Name    REG_SZ    65001')).toBe(false);
  });
});

describe('a kept registry reading', () => {
  test('a failed read reads as nothing, and is tried again once it ages out', async () => {
    let clock = 0;
    let reads = 0;
    const reading = keptReading(() => { reads += 1; return Promise.reject(new Error('reg.exe blocked')); }, { now: () => clock, keptMs: 5_000 });
    expect(await reading()).toBeUndefined();
    expect(await reading()).toBeUndefined();
    clock = 5_000;
    await reading();
    expect(reads).toBe(2);
  });
});
