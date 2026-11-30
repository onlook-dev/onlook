import { expect, test } from 'bun:test';
import { pickProjectFolder } from './folder-picker.js';

const request = { title: 'Choose repository', buttonLabel: 'Open' };
function fixture(options: {
  platform?: NodeJS.Platform;
  enabled?: boolean;
  distros?: string[];
  response?: number;
  path?: string;
  root?: string | null;
  available?: boolean;
} = {}) {
  const dialogs: Electron.OpenDialogOptions[] = [];
  const messages: Electron.MessageBoxOptions[] = [];
  const started: string[] = [];
  const checked: string[] = [];
  let discoveries = 0;
  const deps: Parameters<typeof pickProjectFolder>[1] = {
    platform: options.platform ?? 'win32', wslEnabled: options.enabled ?? true,
    distributions: async () => { discoveries++; return options.distros ?? ['Ubuntu', 'Debian']; },
    distributionRoot: async distro => { started.push(distro); return options.root === null ? undefined : options.root ?? '\\\\wsl.localhost\\' + distro + '\\'; },
    directoryExists: async path => { checked.push(path); return options.available ?? true; },
    open: async opts => { dialogs.push(opts); return { canceled: options.path === undefined, filePaths: options.path === undefined ? [] : [options.path] }; },
    message: async opts => { messages.push(opts); return { response: options.response ?? 0, checkboxChecked: false }; },
  };
  return { deps, dialogs, messages, started, checked, discoveries: () => discoveries };
}

test('ordinary project picking stays unchanged on macOS, Windows without WSL, and with the flag off', async () => {
  for (const options of [
    { platform: 'darwin' as const, path: '/projects/example/app' },
    { distros: [], path: 'C:\\projects\\app' },
    { enabled: false, path: 'C:\\projects\\app' },
  ]) {
    const f = fixture(options);
    expect(await pickProjectFolder(request, f.deps)).toEqual({ canceled: false, folder: { path: options.path, name: 'app' } });
    expect(f.dialogs).toEqual([{ ...request, properties: ['openDirectory', 'createDirectory'] }]);
    expect(f.messages).toEqual([]);
    expect(f.started).toEqual([]);
  }
});

test('choosing a distribution starts it, seeds native browsing and canonicalizes the returned UNC path', async () => {
  const f = fixture({ response: 2, path: '\\\\wsl$\\Debian\\home\\Me\\My App\\' });
  const result = await pickProjectFolder(request, f.deps);
  expect(f.messages[0]?.buttons).toHaveLength(4);
  expect(f.started).toEqual(['Debian']);
  expect(f.dialogs[0]?.defaultPath).toBe('\\\\wsl.localhost\\Debian\\');
  expect(f.checked).toEqual(['\\\\wsl.localhost\\debian\\home\\Me\\My App']);
  expect(result).toEqual({ canceled: false, folder: { path: f.checked[0], name: 'My App', runtime: 'wsl' } });
});

test('directly entered WSL paths are supported even when discovery returns no distros', async () => {
  const f = fixture({ distros: [], path: '\\\\wsl.localhost\\Ubuntu\\home\\me\\app' });
  expect(await pickProjectFolder(request, f.deps)).toEqual({ canceled: false, folder: { path: '\\\\wsl.localhost\\ubuntu\\home\\me\\app', name: 'app', runtime: 'wsl' } });
  expect(f.dialogs[0]?.defaultPath).toBeUndefined();
});

test('Windows location remains an option with WSL installed', async () => {
  const f = fixture({ response: 0, path: 'C:\\projects\\app' });
  expect(await pickProjectFolder(request, f.deps)).toEqual({ canceled: false, folder: { path: 'C:\\projects\\app', name: 'app' } });
  expect(f.started).toEqual([]);
  expect(f.dialogs[0]?.defaultPath).toBeUndefined();
});

test('canceling either chooser has no side effects on project selection', async () => {
  const f = fixture({ response: 3 });
  expect(await pickProjectFolder(request, f.deps)).toEqual({ canceled: true });
  expect(f.dialogs).toEqual([]);
  expect(f.started).toEqual([]);
  const native = fixture({ response: 1 });
  expect(await pickProjectFolder(request, native.deps)).toEqual({ canceled: true });
  expect(native.dialogs).toHaveLength(1);
});

test('unavailable distro, invalid share, inaccessible folder and disabled runtime show warnings', async () => {
  for (const options of [
    { response: 1, root: null },
    { path: '\\\\wsl.localhost\\' },
    { path: '\\\\wsl$\\Ubuntu\\missing', available: false },
    { path: '\\\\wsl$\\Ubuntu\\app', enabled: false },
  ]) {
    const f = fixture(options);
    expect(await pickProjectFolder(request, f.deps)).toEqual({ canceled: true });
    expect(f.messages.at(-1)?.type).toBe('warning');
  }
});

test('WSL-only onboarding cannot accidentally select a native Windows folder', async () => {
  const f = fixture({ path: 'C:\\projects\\app' });
  expect(await pickProjectFolder({ ...request, location: 'wsl' }, f.deps)).toEqual({ canceled: true });
  expect(f.started).toEqual(['Ubuntu']);
  expect(f.messages.at(-1)?.type).toBe('warning');
  const empty = fixture({ distros: [] });
  expect(await pickProjectFolder({ ...request, location: 'wsl' }, empty.deps)).toEqual({ canceled: true });
  expect(empty.dialogs).toEqual([]);
  expect(empty.messages.at(-1)?.type).toBe('warning');
});
