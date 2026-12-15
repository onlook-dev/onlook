import { afterAll, describe, expect, test } from 'bun:test';
import fs, { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTempFixtures, gitOutput as sh, makeDirWithFiles } from '@studio/fixtures';
import { resetUserEnvForTests } from '../env/shell-env.js';
import { git } from '../workspace/git.js';
import { checkFolder, forbiddenFolder, holdsNoFiles, servingWords, START_COMMIT_MESSAGE, type FolderChecked, type ForbiddenRoots } from './folder.js';

afterAll(cleanupTempFixtures);

function folder(name: string): string {
  return realpathSync(makeDirWithFiles({ name }));
}

async function prepareFolder(asked: string, roots?: ForbiddenRoots): Promise<{ ok: true; folder: string; changes: string[] } | Extract<FolderChecked, { ok: false }>> {
  const checked = await checkFolder(asked, roots);
  if (!checked.ok) return checked;
  const started = await checked.start?.();
  if (started?.ok === false) return started;
  return { ok: true, folder: checked.folder, changes: started === undefined ? [] : [started.change] };
}

describe('prepareFolder (ONL-3462)', () => {
  test('checking a folder that needs a repository or a first commit changes nothing in it (ONL-3671)', async () => {
    const empty = folder('open-check-empty');
    const unborn = folder('open-check-unborn');
    sh(unborn, ['init', '--quiet', '-b', 'main']);

    for (const path of [empty, unborn]) expect(await checkFolder(path)).toMatchObject({ ok: true, folder: path, start: expect.any(Function) });

    expect((await git(empty, ['rev-parse', '--git-dir'])).ok).toBe(false);
    expect((await git(unborn, ['rev-parse', '--verify', '--quiet', 'HEAD'])).ok).toBe(false);
  });

  test('an empty folder becomes a repository with one empty commit and no files', async () => {
    const path = folder('open-empty');
    mkdirSync(join(path, 'work'));

    const prepared = await prepareFolder(path);

    expect(prepared.ok).toBe(true);
    expect((await git(path, ['log', '--format=%s%x00%an'])).out).toBe(`${START_COMMIT_MESSAGE}\0Onlook`);
    expect((await git(path, ['ls-files'])).out).toBe('');
    expect((await git(path, ['symbolic-ref', '--short', 'HEAD'])).out).toBe('main');
  });

  test("a new folder holding only agent apps' own settings opens as an empty one does, and the settings stay uncommitted (ONL-3671)", async () => {
    const path = folder('open-agent-settings');
    mkdirSync(join(path, '.claude'));
    writeFileSync(join(path, '.claude', 'settings.local.json'), '{}');
    writeFileSync(join(path, '.mcp.json'), '{}');

    const prepared = await prepareFolder(path);

    expect(prepared.ok && prepared.changes.join(' ')).toContain('.claude, .mcp.json');
    expect((await git(path, ['ls-tree', '-r', '--name-only', 'HEAD'])).out).toBe('');
    expect((await git(path, ['ls-files'])).out).toBe('');
  });

  test("a folder is not empty when work sits beside an agent app's settings, or under a folder of that name further in (ONL-3671)", () => {
    const beside = folder('open-settings-beside');
    mkdirSync(join(beside, '.claude'));
    writeFileSync(join(beside, 'index.html'), 'x');
    const further = folder('open-settings-further');
    mkdirSync(join(further, 'work', '.claude'), { recursive: true });
    writeFileSync(join(further, 'work', '.claude', 'notes.md'), 'x');

    expect(holdsNoFiles(beside)).toBe(false);
    expect(holdsNoFiles(further)).toBe(false);
  });

  test('a repository with no commit gets one empty commit, and its files stay untracked', async () => {
    const path = folder('open-unborn');
    sh(path, ['init', '--quiet', '-b', 'trunk']);
    writeFileSync(join(path, 'index.html'), '<h1>hi</h1>');

    const prepared = await prepareFolder(path);

    expect(prepared.ok && prepared.changes.join(' ')).toContain('branch trunk');
    expect((await git(path, ['ls-files'])).out).toBe('');
    expect((await git(path, ['status', '--porcelain'])).out).toBe('?? index.html');
  });

  test('the first commit holds no file even when files are staged, and they stay staged', async () => {
    const path = folder('open-staged');
    sh(path, ['init', '--quiet', '-b', 'main']);
    writeFileSync(join(path, '.env'), 'SECRET=1\n');
    sh(path, ['add', '.env']);

    const prepared = await prepareFolder(path);

    expect(prepared.ok).toBe(true);
    expect((await git(path, ['ls-tree', '-r', '--name-only', 'HEAD'])).out).toBe('');
    expect((await git(path, ['status', '--porcelain'])).out).toBe('A  .env');
  });

  test('a branch with no commit in a repository that has others is refused and left alone', async () => {
    const path = folder('open-orphan');
    sh(path, ['init', '--quiet', '-b', 'main']);
    writeFileSync(join(path, 'app.ts'), '// seed\n');
    sh(path, ['add', '-A']);
    sh(path, ['-c', 'user.email=fixture@example.com', '-c', 'user.name=Fixture', 'commit', '--quiet', '-m', 'init']);
    sh(path, ['checkout', '--quiet', '--orphan', 'fresh']);
    const refs = sh(path, ['for-each-ref']);

    const prepared = await prepareFolder(path);

    expect(!prepared.ok && prepared.refusal).toContain('fresh');
    expect(prepared).toMatchObject({ errorReason: 'needs_first_commit' });
    expect(sh(path, ['for-each-ref'])).toBe(refs);
    expect((await git(path, ['rev-parse', '--verify', '--quiet', 'HEAD'])).ok).toBe(false);
    expect((await git(path, ['status', '--porcelain'])).out).toBe('A  app.ts');
  });

  test('a repository with commits is left exactly as it was', async () => {
    const path = folder('open-existing');
    sh(path, ['init', '--quiet', '-b', 'main']);
    writeFileSync(join(path, 'app.ts'), '// seed\n');
    sh(path, ['add', '-A']);
    sh(path, ['-c', 'user.email=fixture@example.com', '-c', 'user.name=Fixture', 'commit', '--quiet', '-m', 'init']);
    const before = sh(path, ['log', '--all', '--format=%H']);

    expect(await prepareFolder(path)).toEqual({ ok: true, folder: path, changes: [] });
    expect(sh(path, ['log', '--all', '--format=%H'])).toBe(before);
  });

  test('a folder with files and no repository is refused and left alone when opening one without git is not allowed (ONL-3690)', async () => {
    const path = folder('open-loose-relayed');
    writeFileSync(join(path, 'notes.txt'), 'x');

    expect(await checkFolder(path)).toMatchObject({ ok: false, errorReason: 'needs_git_init' });
    expect(existsSync(join(path, '.git'))).toBe(false);
  });

  test('a folder with files and no repository opens as it is, and nothing in it changes (ONL-3690)', async () => {
    const path = folder('open-loose');
    writeFileSync(join(path, 'notes.txt'), 'x');

    expect(await checkFolder(path, undefined, true)).toEqual({ ok: true, folder: path, history: 'none' });
    expect(await checkFolder(join(path, 'notes.txt'), undefined, true)).toEqual({ ok: true, folder: path, history: 'none' });
    expect(holdsNoFiles(path)).toBe(false);
    expect(existsSync(join(path, '.git'))).toBe(false);
  });

  test("the home folder's Desktop, Documents and Downloads without a repository are refused, and a folder inside them opens (ONL-3690)", async () => {
    const home = folder('open-standard-home');
    for (const name of ['Desktop', 'Documents', 'Downloads']) {
      mkdirSync(join(home, name, 'site'), { recursive: true });
      writeFileSync(join(home, name, 'site', 'index.html'), '<h1>hi</h1>');

      expect(await checkFolder(join(home, name), { home, onlookData: [] }, true)).toMatchObject({ ok: false, errorReason: 'forbidden_folder' });
      expect(await checkFolder(join(home, name, 'site'), { home, onlookData: [] }, true)).toEqual({ ok: true, folder: join(home, name, 'site'), history: 'none' });
    }
  });

  test('a hidden folder in the home folder, a folder inside one, and anything in its Library are refused without a repository (ONL-3690)', async () => {
    const home = folder('open-hidden-home');
    const roots = { home, onlookData: [] };
    for (const path of ['.ssh', join('.aws', 'sso'), join('Library', 'Keychains'), join('code', '.private', 'site')]) {
      mkdirSync(join(home, path), { recursive: true });
      writeFileSync(join(home, path, 'id_ed25519'), 'key');

      expect({ path, checked: await checkFolder(join(home, path), roots, true) }).toMatchObject({ path, checked: { ok: false, errorReason: 'forbidden_folder' } });
      expect({ path, checked: await checkFolder(join(home, path, 'id_ed25519'), roots, true) }).toMatchObject({ path, checked: { ok: false, errorReason: 'forbidden_folder' } });
    }
    mkdirSync(join(home, 'code', 'site'), { recursive: true });
    writeFileSync(join(home, 'code', 'site', 'index.html'), '<h1>hi</h1>');
    expect(await checkFolder(join(home, 'code', 'site'), roots, true)).toEqual({ ok: true, folder: join(home, 'code', 'site'), history: 'none' });
  });

  test('a link to a hidden folder is refused as the folder it leads to (ONL-3690)', async () => {
    const home = folder('open-hidden-link');
    mkdirSync(join(home, '.ssh'));
    writeFileSync(join(home, '.ssh', 'id_ed25519'), 'key');
    symlinkSync(join(home, '.ssh'), join(home, 'keys'));

    expect(await checkFolder(join(home, 'keys'), { home, onlookData: [] }, true)).toMatchObject({ ok: false, errorReason: 'forbidden_folder' });
  });

  test('a Desktop a cloud drive moved into the Library is refused where it really is, and a folder inside it still opens (ONL-3690)', async () => {
    const home = folder('open-moved-desktop');
    const moved = join(home, 'Library', 'CloudStorage', 'OneDrive', 'Desktop');
    mkdirSync(join(moved, 'site'), { recursive: true });
    writeFileSync(join(moved, 'notes.txt'), 'x');
    writeFileSync(join(moved, 'site', 'index.html'), '<h1>hi</h1>');
    symlinkSync(moved, join(home, 'Desktop'));
    const roots = { home, onlookData: [] };

    expect(await checkFolder(join(home, 'Desktop'), roots, true)).toMatchObject({ ok: false, errorReason: 'forbidden_folder' });
    expect(await checkFolder(moved, roots, true)).toMatchObject({ ok: false, errorReason: 'forbidden_folder' });
    expect(await checkFolder(join(home, 'Desktop', 'site'), roots, true)).toEqual({ ok: true, folder: join(moved, 'site'), history: 'none' });
  });

  test.skipIf(process.platform !== 'darwin')('the disk under the data volume\'s own names, which holds the home folder, is refused without a repository (ONL-3690)', async () => {
    const home = folder('open-volume-home');
    for (const path of ['/System/Volumes/Data', '/System/Volumes', '/System']) {
      expect({ path, checked: await checkFolder(path, { home, onlookData: [] }, true) }).toMatchObject({ path, checked: { ok: false, errorReason: 'forbidden_folder' } });
    }
  });

  test('a hidden folder inside Desktop, Documents or Downloads is refused too (ONL-3690)', async () => {
    const home = folder('open-hidden-standard');
    for (const name of ['Desktop', 'Documents', 'Downloads']) {
      mkdirSync(join(home, name, '.config', 'gh'), { recursive: true });
      writeFileSync(join(home, name, '.config', 'gh', 'hosts.yml'), 'token');

      expect(await checkFolder(join(home, name, '.config', 'gh'), { home, onlookData: [] }, true)).toMatchObject({ ok: false, errorReason: 'forbidden_folder' });
    }
  });

  test.skipIf(process.platform !== 'darwin')("the home folder, its Library and its hidden folders are refused under every spelling Electron's realpath gives them (ONL-3690)", async () => {
    const home = folder('open-alias-home');
    for (const path of ['.ssh', join('.config', 'gh'), join('Library', 'Keychains'), 'Desktop', 'site']) {
      mkdirSync(join(home, path), { recursive: true });
      writeFileSync(join(home, path, 'file.txt'), 'x');
    }
    writeFileSync(join(home, 'top.txt'), 'x');
    const bunRealpath = fs.realpathSync.native;
    const prefixes = ['/System/Volumes/Data', '/.nofollow'];
    const keepsPrefix = (path: fs.PathLike, ...rest: unknown[]): string => {
      const asked = String(path);
      const prefix = prefixes.find((candidate) => asked.startsWith(`${candidate}/`));
      const real = (bunRealpath as (path: string, ...rest: unknown[]) => string)(prefix === undefined ? asked : asked.slice(prefix.length), ...rest);
      return prefix === undefined ? real : `${prefix}${real}`;
    };
    Object.assign(fs.realpathSync, { native: keepsPrefix });
    try {
      expect(fs.realpathSync.native(`/System/Volumes/Data${home}`)).toBe(`/System/Volumes/Data${home}`);
      const roots = { home, onlookData: [] };
      for (const prefix of ['', ...prefixes]) {
        for (const path of ['', '.ssh', join('.config', 'gh'), join('Library', 'Keychains'), 'Desktop']) {
          expect({ prefix, path, checked: await checkFolder(prefix + join(home, path), roots, true) }).toMatchObject({ prefix, path, checked: { ok: false, errorReason: 'forbidden_folder' } });
        }
        expect(await checkFolder(prefix + join(home, 'site'), roots, true)).toEqual({ ok: true, folder: join(home, 'site'), history: 'none' });
      }
    } finally {
      Object.assign(fs.realpathSync, { native: bunRealpath });
    }
  });

  test('a Desktop that is a repository opens as one (ONL-3690)', async () => {
    const home = folder('open-standard-repo');
    const desktop = join(home, 'Desktop');
    mkdirSync(desktop);
    sh(desktop, ['init', '--quiet', '-b', 'main']);
    writeFileSync(join(desktop, 'index.html'), '<h1>hi</h1>');
    sh(desktop, ['add', '-A']);
    sh(desktop, ['-c', 'user.email=fixture@example.com', '-c', 'user.name=Fixture', 'commit', '--quiet', '-m', 'init']);

    expect(await checkFolder(desktop, { home, onlookData: [] })).toEqual({ ok: true, folder: desktop });
  });

  test('a folder or a file inside a repository opens the repository (ONL-3671)', async () => {
    const top = folder('open-repo');
    sh(top, ['init', '--quiet', '-b', 'main']);
    mkdirSync(join(top, 'apps', 'web'), { recursive: true });
    writeFileSync(join(top, 'apps', 'web', 'page.tsx'), 'x');
    sh(top, ['-c', 'user.email=fixture@example.com', '-c', 'user.name=Fixture', 'commit', '--quiet', '--allow-empty', '-m', 'init']);

    for (const asked of [join(top, 'apps', 'web'), join(top, 'apps', 'web', 'page.tsx')]) {
      expect(await checkFolder(asked)).toEqual({ ok: true, folder: top });
    }
  });

  test('a file opens the folder that holds it, where the link sits and not where it leads (ONL-3671)', async () => {
    const path = folder('open-file');
    sh(path, ['init', '--quiet', '-b', 'main']);
    sh(path, ['-c', 'user.email=fixture@example.com', '-c', 'user.name=Fixture', 'commit', '--quiet', '--allow-empty', '-m', 'init']);
    writeFileSync(join(path, 'index.html'), '<h1>hi</h1>');
    const elsewhere = join(folder('open-file-elsewhere'), 'shared.html');
    writeFileSync(elsewhere, 'x');
    symlinkSync(elsewhere, join(path, 'linked.html'));

    for (const file of ['index.html', 'linked.html']) expect(await checkFolder(join(path, file))).toEqual({ ok: true, folder: path });
  });

  test("a folder inside a repository with no commits is refused, and no commit is made in a repository the agent didn't name (ONL-3671)", async () => {
    const top = folder('open-stray-repo');
    sh(top, ['init', '--quiet', '-b', 'main']);
    mkdirSync(join(top, 'site'));

    const prepared = await prepareFolder(join(top, 'site'));

    expect(!prepared.ok && prepared.refusal).toContain(`git repository at ${top}, which has no commits`);
    expect(prepared).toMatchObject({ errorReason: 'name_the_folder' });
    expect((await git(top, ['rev-parse', '--verify', '--quiet', 'HEAD'])).ok).toBe(false);
  });

  test('a file never starts a repository or makes a commit: its folder has to be asked for by name (ONL-3671)', async () => {
    const unborn = folder('open-file-unborn');
    sh(unborn, ['init', '--quiet', '-b', 'main']);
    writeFileSync(join(unborn, 'README.md'), 'x');
    const fresh = folder('open-file-fresh');
    writeFileSync(join(fresh, '.mcp.json'), '{}');

    for (const [path, file] of [[unborn, 'README.md'], [fresh, '.mcp.json']] as const) {
      const checked = await checkFolder(join(path, file));
      expect(!checked.ok && checked.refusal).toContain(`call open_folder with ${path}`);
      expect((await checkFolder(path)).ok).toBe(true);
    }
  });

  test('a file in the home folder is refused as the home folder is (ONL-3671)', async () => {
    const home = folder('open-home-file');
    writeFileSync(join(home, 'index.html'), 'x');

    const checked = await checkFolder(join(home, 'index.html'), { home, onlookData: [] });

    expect(!checked.ok && checked.refusal).toContain('your home folder');
  });

  test('a checkout whose git folder lives elsewhere is refused before any commit', async () => {
    const base = folder('open-separate');
    const checkout = join(base, 'checkout');
    mkdirSync(checkout);
    sh(base, ['init', '--quiet', '-b', 'main', `--separate-git-dir=${join(base, 'elsewhere.git')}`, checkout]);

    const prepared = await prepareFolder(checkout);

    expect(!prepared.ok && prepared.refusal).toContain('somewhere else');
    expect(prepared).toMatchObject({ errorReason: 'unsupported_repository' });
    expect((await git(checkout, ['rev-parse', '--verify', '--quiet', 'HEAD'])).ok).toBe(false);
  });
});

async function withEnv<T>(env: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const before = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  resetUserEnvForTests();
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetUserEnvForTests();
  }
}

describe('prepareFolder refuses what it cannot open, in words that lead on (ONL-3462)', () => {
  test('a repository with fetched history and no commit of its own is told to fetch and check out, and left alone', async () => {
    const source = folder('open-remote-source');
    sh(source, ['init', '--quiet', '-b', 'main']);
    sh(source, ['-c', 'user.email=fixture@example.com', '-c', 'user.name=Fixture', 'commit', '--quiet', '--allow-empty', '-m', 'init']);
    const path = folder('open-remote');
    sh(path, ['init', '--quiet', '-b', 'main']);
    sh(path, ['remote', 'add', 'origin', source]);
    sh(path, ['fetch', '--quiet', 'origin']);

    const prepared = await prepareFolder(path);

    expect(!prepared.ok && prepared.refusal).toContain('fetch');
    expect((await git(path, ['rev-parse', '--verify', '--quiet', 'HEAD'])).ok).toBe(false);
  });

  test('a clone of an empty repository is refused, told to fetch if the remote has history and to make a first commit if not', async () => {
    const source = folder('open-empty-source');
    sh(source, ['init', '--quiet', '--bare']);
    const parent = folder('open-empty-clone');
    sh(parent, ['clone', '--quiet', source, 'site']);
    const path = join(parent, 'site');

    const prepared = await prepareFolder(path);

    expect(!prepared.ok && prepared.refusal).toContain('fetch from');
    expect(!prepared.ok && prepared.refusal).toContain('first commit');
    expect((await git(path, ['rev-parse', '--verify', '--quiet', 'HEAD'])).ok).toBe(false);
  });

  test('a remote added but never fetched is refused with both ways on, since its history is unknown', async () => {
    const source = folder('open-unfetched-source');
    sh(source, ['init', '--quiet', '-b', 'main']);
    sh(source, ['-c', 'user.email=fixture@example.com', '-c', 'user.name=Fixture', 'commit', '--quiet', '--allow-empty', '-m', 'init']);
    const path = folder('open-unfetched');
    sh(path, ['init', '--quiet', '-b', 'main']);
    sh(path, ['remote', 'add', 'origin', source]);

    const prepared = await prepareFolder(path);

    expect(!prepared.ok && prepared.refusal).toContain('fetch from');
    expect(!prepared.ok && prepared.refusal).toContain('first commit');
    expect((await git(path, ['rev-parse', '--verify', '--quiet', 'HEAD'])).ok).toBe(false);
  });

  test('a HEAD that points outside the branches is refused before any commit', async () => {
    const path = folder('open-odd-head');
    sh(path, ['init', '--quiet', '-b', 'main']);
    sh(path, ['symbolic-ref', 'HEAD', 'refs/tags/start']);

    const prepared = await prepareFolder(path);

    expect(prepared.ok).toBe(false);
    expect(sh(path, ['for-each-ref'])).toBe('');
  });

  test('a folder inside a repository that holds the home folder is told to start its own, not sent to the home folder', async () => {
    const home = folder('open-home-repo');
    sh(home, ['init', '--quiet', '-b', 'main']);
    mkdirSync(join(home, 'site'));

    const prepared = await prepareFolder(join(home, 'site'), { home, onlookData: [] });

    expect(!prepared.ok && prepared.refusal).toContain('git init');
    expect(!prepared.ok && prepared.refusal).not.toContain(`Call open_folder with ${home}`);
    expect(prepared).toMatchObject({ errorReason: 'needs_git_init' });
  });

  test('a repository git refuses for its owner says so, naming the folder to trust', async () => {
    const path = folder('open-owner');
    sh(path, ['init', '--quiet', '-b', 'main']);
    writeFileSync(join(path, 'index.html'), '<h1>hi</h1>');

    const prepared = await withEnv({ GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TEST_ASSUME_DIFFERENT_OWNER: '1', LANG: 'de_DE.UTF-8', LC_ALL: 'de_DE.UTF-8' }, () => prepareFolder(path));

    expect(!prepared.ok && prepared.refusal).toContain(`safe.directory ${path}\``);
  });

  test('a repository git refuses for its owner is named whole when its path holds an apostrophe', async () => {
    const path = folder("open-owner's");
    sh(path, ['init', '--quiet', '-b', 'main']);
    writeFileSync(join(path, 'index.html'), '<h1>hi</h1>');

    const prepared = await withEnv({ GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' }, () => prepareFolder(path));

    expect(!prepared.ok && prepared.refusal).toContain(`safe.directory ${path}\``);
  });

  test('a folder inside a repository git refuses for its owner names the repository to trust', async () => {
    const top = folder('open-owner-parent');
    sh(top, ['init', '--quiet', '-b', 'main']);
    mkdirSync(join(top, 'site'));
    writeFileSync(join(top, 'site', 'index.html'), '<h1>hi</h1>');

    const prepared = await withEnv({ GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' }, () => prepareFolder(join(top, 'site')));

    expect(!prepared.ok && prepared.refusal).toContain(`safe.directory ${top}\``);
    expect(prepared).toMatchObject({ errorReason: 'git_not_trusted' });
  });

  test('with git missing, a real repository is told git is missing, never to start one (ONL-3671)', async () => {
    const path = folder('open-no-git');
    sh(path, ['init', '--quiet', '-b', 'main']);
    writeFileSync(join(path, 'index.html'), '<h1>hi</h1>');

    const prepared = await withEnv({ PATH: folder('open-no-git-bin') }, () => prepareFolder(path));

    expect(!prepared.ok && prepared.refusal).toContain('needs git');
    expect(prepared).toMatchObject({ errorReason: 'git_missing' });
    expect(!prepared.ok && prepared.refusal).not.toContain('git init');
  });

  test('with git missing, a folder with files and no repository still opens as it is, and an empty one is told git is missing (ONL-3690)', async () => {
    const loose = folder('open-no-git-loose');
    writeFileSync(join(loose, 'index.html'), '<h1>hi</h1>');
    const empty = folder('open-no-git-empty');
    const bin = folder('open-no-git-loose-bin');

    expect(await withEnv({ PATH: bin }, () => checkFolder(loose, undefined, true))).toEqual({ ok: true, folder: loose, history: 'none' });
    expect(await withEnv({ PATH: bin }, () => prepareFolder(empty))).toMatchObject({ errorReason: 'git_missing' });
  });

  test('with git missing, a folder inside a repository is told git is missing (ONL-3690)', async () => {
    const top = folder('open-no-git-parent');
    sh(top, ['init', '--quiet', '-b', 'main']);
    mkdirSync(join(top, 'site'));
    writeFileSync(join(top, 'site', 'index.html'), '<h1>hi</h1>');

    const prepared = await withEnv({ PATH: folder('open-no-git-parent-bin') }, () => prepareFolder(join(top, 'site')));

    expect(prepared).toMatchObject({ errorReason: 'git_missing' });
  });

  test('a repository git cannot read is told what git said, never to start one (ONL-3671)', async () => {
    const path = folder('open-bad-config');
    sh(path, ['init', '--quiet', '-b', 'main']);
    writeFileSync(join(path, '.git', 'config'), '[core\n');

    const prepared = await prepareFolder(path);

    expect(!prepared.ok && prepared.refusal).toContain('bad config');
    expect(prepared).toMatchObject({ errorReason: 'git_failed' });
    expect(!prepared.ok && prepared.refusal).not.toContain('git init');
  });

  test('a worktree whose repository is gone is told so, never to start one (ONL-3671)', async () => {
    const path = folder('open-gone');
    writeFileSync(join(path, '.git'), `gitdir: ${join(path, '..', 'moved', '.git', 'worktrees', 'site')}\n`);
    writeFileSync(join(path, 'index.html'), '<h1>hi</h1>');

    const prepared = await prepareFolder(path);

    expect(!prepared.ok && prepared.refusal).toContain('moved or deleted');
    expect(prepared).toMatchObject({ errorReason: 'unsupported_repository' });
    expect(!prepared.ok && prepared.refusal).not.toContain('git init');
  });

  test('a bare repository says it has no files to show', async () => {
    const path = folder('open-bare');
    sh(path, ['init', '--quiet', '--bare']);

    const prepared = await prepareFolder(path);

    expect(!prepared.ok && prepared.refusal).toContain('bare repository');
    expect(prepared).toMatchObject({ errorReason: 'unsupported_repository' });
  });
});

describe('the Start commit (ONL-3462)', () => {
  test('is by Onlook, whatever author and committer the environment names', async () => {
    const path = folder('open-author');
    sh(path, ['init', '--quiet', '-b', 'main']);

    const prepared = await withEnv(
      { GIT_AUTHOR_NAME: 'Someone', GIT_AUTHOR_EMAIL: 'someone@example.com', GIT_COMMITTER_NAME: '', GIT_COMMITTER_EMAIL: 'other@example.com' },
      () => prepareFolder(path),
    );

    expect(prepared.ok).toBe(true);
    expect((await git(path, ['log', '--format=%an %ae %cn %ce'])).out).toBe('Onlook studio@noreply.onlook.com Onlook studio@noreply.onlook.com');
  });
});

describe('servingWords (ONL-3462)', () => {
  test("a Project Onlook made says Onlook runs it and its agent may work there, never that the caller must", () => {
    const words = servingWords({ kind: 'onlook', isStarter: true }).join(' ');

    expect(words).toContain('runs its server');
    expect(words).not.toContain('no Start for the person to press');
    expect(words).not.toContain('Start its dev server yourself');
  });

  test("an imported Project says it is a worktree of the person's repository, not a copy of Onlook's own", () => {
    const words = servingWords({ kind: 'onlook', isStarter: false }).join(' ');

    expect(words).toContain("the person's repository");
    expect(words).not.toContain("Onlook's own copy");
  });

  test('a folder shown in place that runs its own server says there is no Start for the person to press', () => {
    expect(servingWords({ kind: 'in-place', isPlain: false }).join(' ')).toContain('no Start for the person to press');
  });

  test('a plain folder Onlook serves itself says the person can stop and start that server', () => {
    const words = servingWords({ kind: 'in-place', isPlain: true, served: { url: 'http://localhost:4100', frameId: 'f1', made: true } }).join(' ');
    expect(words).toContain('Stop');
    expect(words).not.toContain('no Start for the person to press');
  });

  test('a folder shown in place offers Project Chat only where the Onlook Agent runs there', () => {
    const chat = "ask Onlook's own agent to work here";
    expect(servingWords({ kind: 'in-place', isPlain: false, chat: false }).join(' ')).not.toContain(chat);
    expect(servingWords({ kind: 'in-place', isPlain: false, chat: true }).join(' ')).toContain(chat);
  });
});

describe('forbiddenFolder (ONL-3462)', () => {
  const roots = { home: '/srv/people/a', onlookData: ['/srv/people/a/Library/Onlook', '/srv/people/a/Onlook Projects'] };

  test("refuses the disk, the home folder, anything above it, and anything holding or inside Onlook's own data", () => {
    for (const path of ['/', '/srv/people', '/srv/people/a', '/srv/people/a/Library/Onlook/x', '/srv/people/a/Library', '/srv/people/a/Onlook Projects/agent/site']) {
      expect(forbiddenFolder(path, roots)).toBeDefined();
    }
  });

  test('allows a project folder under the home folder', () => {
    expect(forbiddenFolder('/srv/people/a/Documents/Codex/chat', roots)).toBeUndefined();
  });
});
