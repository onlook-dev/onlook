import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { cleanupTempFixtures, makeDirWithFiles, makeStateRoot, makeWorkspaceRoot, restoreWorkspaceRoot } from '@studio/fixtures';
import { canonicalPath } from '../lib/canonical-path.js';
import type { OutsideAgentErrorReason } from '../telemetry/events.js';
import { rememberProject, resetWorkspaceCache, workspaceRoot } from '../workspace/store.js';
import { openFolder, openFolderAnswer, type OpenFolderPorts } from './open-folder.js';
import { elsewhere } from './where.js';

const enteringStateRoot = process.env['STUDIO_STATE_ROOT'];

function seedCopyOfCheckout(name: string): { checkout: string; copy: string } {
  process.env['STUDIO_WORKSPACE_ROOT'] = makeWorkspaceRoot({ name: `${name}-root` });
  process.env['STUDIO_STATE_ROOT'] = makeStateRoot({ name: `${name}-state` });
  resetWorkspaceCache();
  const checkout = makeDirWithFiles({ name: `${name}-checkout` });
  const copy = join(workspaceRoot(), 'github.com-a-site', 'site-a1');
  mkdirSync(copy, { recursive: true });
  const record = { workspaceName: 'site', baseBranch: 'main', sourceRepoName: 'site', sourcePath: checkout, sourceRepoRoot: checkout, repoIdentity: 'github.com/a/site', copiedEnvFiles: [] };
  rememberProject({ ...record, workspacePath: checkout, branchName: 'main', placement: 'in-place' });
  rememberProject({ ...record, workspacePath: copy, workspaceName: 'site-a1', branchName: 'onlook/site', origin: 'imported' });
  return { checkout, copy };
}

afterAll(() => {
  restoreWorkspaceRoot();
  if (enteringStateRoot === undefined) delete process.env['STUDIO_STATE_ROOT'];
  else process.env['STUDIO_STATE_ROOT'] = enteringStateRoot;
  cleanupTempFixtures();
});

const FOLDER = '/srv/work/site';

function ports(overrides: Partial<OpenFolderPorts> = {}): { ports: OpenFolderPorts; asked: string[] } {
  const asked: string[] = [];
  let isRegistered = overrides.resolveProject !== undefined;
  const note = (step: string): void => {
    asked.push(step);
  };
  return {
    asked,
    ports: {
      resolveProject: () => undefined,
      hasWindow: () => true,
      hasTab: () => false,
      isAtProjectLimit: () => false,
      tabCapText: () => '',
      inPlaceList: () => 'ok',
      checkFolder: (folder) => Promise.resolve({ ok: true, folder }),
      register: (folder) => {
        note('register');
        isRegistered = true;
        return Promise.resolve({ ok: true, workspacePath: folder });
      },
      ensureOpen: () => Promise.resolve({ ok: true }),
      project: () => (isRegistered ? { placement: 'in-place', branchName: 'main' } : undefined),
      reveal: () => null,
      hidePanels: (cwd) => {
        note(`hide ${cwd}`);
        return Promise.resolve(true);
      },
      servePlainFolder: () => {
        note('serve');
        return Promise.resolve(undefined);
      },
      servesPlainFolder: () => false,
      isStarterServed: () => false,
      elsewhere: () => undefined,
      ...overrides,
    },
  };
}

describe('open_folder (ONL-3462)', () => {
  test.each(['unreadable', 'newer'] as const)('a list of folders shown in place that is %s is refused before anything in the folder changes', async (list) => {
    const rig = ports({ inPlaceList: () => list });

    const reply = await openFolder(FOLDER, rig.ports);

    expect(reply.isError).toBe(true);
    expect(reply.text).toContain('Onlook changed nothing');
    expect(rig.asked).toEqual([]);
  });

  test('a path starting with ~ is read from the home folder, for a new folder and for a Project (ONL-3671)', async () => {
    const asked: string[] = [];
    const rig = ports({ resolveProject: (path) => { asked.push(path); return undefined; }, project: () => undefined });

    const reply = await openFolder('~/work/site', rig.ports);

    expect(asked[0]).toBe(join(homedir(), 'work', 'site'));
    expect(reply.text).toContain(`Onlook now shows ${join(homedir(), 'work', 'site')} as a Project`);
  });

  test('the reply names the folder Onlook opened when it is not the one asked for (ONL-3671)', async () => {
    const reply = await openFolder(`${FOLDER}/apps/web`, ports({ checkFolder: () => Promise.resolve({ ok: true, folder: FOLDER }) }).ports);

    expect(reply.isError).toBe(false);
    expect(reply.text).toContain(`${FOLDER}/apps/web is inside ${FOLDER}, so Onlook opened ${FOLDER}`);
    expect(reply.text).toContain(`Use ${FOLDER} as the project argument`);
  });

  test('a folder that is not on a branch says commits there belong to none, when first opened and again (ONL-3671)', async () => {
    let isKnown = false;
    const { ports: detached } = ports({
      project: () => (isKnown ? { placement: 'in-place', branchName: '' } : undefined),
      register: (folder) => { isKnown = true; return Promise.resolve({ ok: true, workspacePath: folder }); },
    });

    for (let opened = 0; opened < 2; opened += 1) expect((await openFolder(FOLDER, detached)).text).toContain('belongs to no branch');
    expect((await openFolder(FOLDER, ports().ports)).text).not.toContain('belongs to no branch');
  });

  test('a folder with no repository is registered as one, and the reply says it has none, not that it is on no branch (ONL-3690)', async () => {
    const registered: (string | undefined)[] = [];
    let isKnown = false;
    const { ports: loose } = ports({
      checkFolder: (folder) => Promise.resolve({ ok: true, folder, history: 'none' }),
      register: (folder, history) => { registered.push(history); isKnown = true; return Promise.resolve({ ok: true, workspacePath: folder }); },
      project: () => (isKnown ? { placement: 'in-place', branchName: '', history: 'none' } : undefined),
    });

    const reply = await openFolder(FOLDER, loose);

    expect(registered).toEqual(['none']);
    expect(reply).toMatchObject({ isError: false });
    expect(reply.text).toContain('Onlook changed nothing in the folder.');
    expect(reply.text).toContain('has no git repository');
    expect(reply.text).not.toContain('belongs to no branch');
  });

  test('a plain site is served only when its own folder is asked for; a part of the repository is not, and the reply says how to show it (ONL-3671)', async () => {
    const top = canonicalPath(makeDirWithFiles({ name: 'open-part' }));
    for (const folder of ['apps/web', 'new-site']) mkdirSync(join(top, folder), { recursive: true });
    writeFileSync(join(top, 'apps', 'web', 'package.json'), '{}');
    writeFileSync(join(top, 'index.html'), 'x');
    const opening = async (asked: string, isKnown: boolean) => {
      const rig = ports({ servesPlainFolder: () => true, checkFolder: () => Promise.resolve({ ok: true, folder: top }), ...(isKnown ? { resolveProject: () => top } : {}) });
      const reply = await openFolder(join(top, asked), rig.ports);
      return { isServed: rig.asked.includes('serve'), text: reply.text };
    };

    for (const isKnown of [false, true]) {
      for (const part of ['apps/web', 'apps', 'new-site']) {
        const opened = await opening(part, isKnown);
        expect({ part, isServed: opened.isServed }).toEqual({ part, isServed: false });
        expect(opened.text).toContain(`To show ${join(top, part)}, run a server for it yourself`);
        expect(opened.text).toContain(`call open_folder with ${top}`);
      }
      for (const whole of ['.', 'index.html']) expect((await opening(whole, isKnown)).isServed).toBe(true);
    }
  });

  describe('inside a checkout Onlook already shows', () => {
    const inner = `${FOLDER}/.claude/worktrees/feature`;
    const known = new Set([FOLDER]);
    const inside = (overrides: Partial<OpenFolderPorts>) => ports({ resolveProject: () => FOLDER, project: (cwd) => (known.has(cwd) ? { placement: 'in-place', branchName: 'main' } : undefined), ...overrides });

    test('a worktree Onlook has not seen opens as itself, and so does a folder in it (ONL-3671)', async () => {
      for (const asked of [inner, `${inner}/src`]) {
        known.delete(inner);
        const rig = inside({ checkFolder: () => Promise.resolve({ ok: true, folder: inner }), register: (folder) => { known.add(folder); return Promise.resolve({ ok: true, workspacePath: folder }); } });

        expect((await openFolder(asked, rig.ports)).text).toContain(`Onlook now shows ${inner} as a Project`);
      }
    });

    test('a worktree Onlook already shows opens again without being registered again (ONL-3671)', async () => {
      known.add(inner);
      const rig = inside({ checkFolder: () => Promise.resolve({ ok: true, folder: inner }) });

      const reply = await openFolder(`${inner}/src`, rig.ports);

      expect(rig.asked).not.toContain('register');
      expect(reply.text).toContain(`is inside the Project at ${inner}, so`);
    });

    test.each([
      ['a plain folder', { ok: true, folder: FOLDER }],
      ['a submodule, or anything else that would be refused alone', { ok: false, errorReason: 'unsupported_repository', refusal: 'no' }],
      ['an empty folder or a repository with no commits', { ok: true, folder: inner, start: () => { throw new Error('started'); } }],
      ['a folder with no repository (ONL-3690)', { ok: true, folder: inner, history: 'none' }],
    ] as const)('%s opens the checkout, and nothing is started in it (ONL-3671)', async (_what, checked) => {
      const rig = inside({ checkFolder: () => Promise.resolve(checked) });

      const reply = await openFolder(inner, rig.ports);

      expect(rig.asked).not.toContain('register');
      expect(reply.text).toContain(`is inside the Project at ${FOLDER}, so`);
    });
  });

  test('at the tab limit, a folder Onlook would refuse hears why, not to close a tab (ONL-3671)', async () => {
    const rig = ports({ isAtProjectLimit: () => true, tabCapText: () => 'close a tab', checkFolder: () => Promise.resolve({ ok: false, errorReason: 'needs_git_init', refusal: 'no repository there' }) });

    expect(await openFolder(FOLDER, rig.ports)).toEqual({ text: 'no repository there', isError: true, errorReason: 'needs_git_init' });
  });

  test('at the tab limit, a folder that could open is left unchanged and unregistered, and the agent hears no error (ONL-3671, ONL-3689)', async () => {
    const rig = ports({
      isAtProjectLimit: () => true,
      tabCapText: () => 'close a tab',
      checkFolder: (folder) => Promise.resolve({ ok: true, folder, start: () => { rig.asked.push('start'); return Promise.resolve({ ok: true, change: 'made a commit' }); } }),
    });

    const reply = await openFolder(FOLDER, rig.ports);

    expect(reply).toEqual({ text: expect.stringContaining('close a tab'), isError: false, errorReason: 'tab_limit' });
    expect(rig.asked).toEqual([]);
  });

  test("what Onlook changed in the folder is named in the reply, refused later or not (ONL-3671)", async () => {
    const checkFolder: OpenFolderPorts['checkFolder'] = (folder) => Promise.resolve({ ok: true, folder, start: () => Promise.resolve({ ok: true, change: 'Onlook made one empty commit.' }) });

    expect((await openFolder(FOLDER, ports({ checkFolder }).ports)).text).toContain('Onlook made one empty commit.');
    expect((await openFolder(FOLDER, ports({ checkFolder, register: () => Promise.resolve({ ok: false, reason: 'busy' }) }).ports)).text).toContain('Onlook made one empty commit.');
  });

  test.each([
    ['no_window', { hasWindow: () => false }],
    ['project_list_unreadable', { inPlaceList: () => 'newer' }],
    ['git_failed', { checkFolder: (folder) => Promise.resolve({ ok: true, folder, start: () => Promise.resolve({ ok: false, errorReason: 'git_failed', refusal: 'no' }) }) }],
    ['busy', { register: () => Promise.resolve({ ok: false, reason: 'busy' }) }],
    ['canvas_timeout', { ensureOpen: () => Promise.resolve({ ok: false, reason: 'no', errorReason: 'canvas_timeout' }) }],
    ['unknown_project', { resolveProject: () => FOLDER, project: () => undefined }],
  ] satisfies [OutsideAgentErrorReason, Partial<OpenFolderPorts>][])('a refusal is counted as %s, whichever step refused (ONL-3612)', async (errorReason, overrides) => {
    expect(await openFolder(FOLDER, ports(overrides).ports)).toMatchObject({ isError: true, errorReason });
  });

  test('a folder already shown in place is served and answered with the in-place lines', async () => {
    const rig = ports({ resolveProject: () => FOLDER });

    const reply = await openFolder(FOLDER, rig.ports);

    expect(rig.asked).toEqual(['serve']);
    expect(reply.text).toContain('no Start for the person to press');
  });

  test('a Project Onlook made is answered with what serves it, and nothing is served for it', async () => {
    const rig = ports({ resolveProject: () => FOLDER, project: () => ({ branchName: 'onlook/site' }), isStarterServed: () => true });

    const reply = await openFolder(FOLDER, rig.ports);

    expect(rig.asked).toEqual([]);
    expect(reply.isError).toBe(false);
    expect(reply.text).toContain('runs its server');
    expect(reply.text).not.toContain('no Start for the person to press');
  });

  test('closes the side panels before Onlook serves the folder when asked, and says so (ONL-3492)', async () => {
    const rig = ports({ resolveProject: () => FOLDER });

    const reply = await openFolder(FOLDER, rig.ports, { hidePanels: true });

    expect(rig.asked).toEqual([`hide ${FOLDER}`, 'serve']);
    expect(reply.text).toContain('side panels');
  });

  test('leaves the side panels as they are when not asked (ONL-3492)', async () => {
    const rig = ports({ resolveProject: () => FOLDER });

    const reply = await openFolder(FOLDER, rig.ports);

    expect(rig.asked).toEqual(['serve']);
    expect(reply.text).not.toContain('side panels');
  });

  test('an open Project is answered as not in front, and why, while the person is opening another tab', async () => {
    const held = 'The person is opening another tab.';
    const reply = await openFolder(FOLDER, ports({ resolveProject: () => FOLDER, hasTab: () => true, reveal: () => held }).ports);

    expect(reply.isError).toBe(false);
    expect(reply.text).toContain(held);
  });
});

describe("open_folder names Onlook's other Projects of the same repository", () => {
  test("to an agent on this Mac, giving each one's folder, and to no relayed agent", async () => {
    const { checkout, copy } = seedCopyOfCheckout('open-folder-elsewhere');
    const reply = (via: 'local' | 'cloud') => openFolder(checkout, ports({ resolveProject: () => checkout, elsewhere: (cwd) => elsewhere(cwd, via, () => false) }).ports);
    const local = await reply('local');
    expect(local.isError).toBe(false);
    expect(local.text).toContain(`${canonicalPath(copy)}, Onlook's copy of ${canonicalPath(checkout)}, on branch onlook/site`);
    expect((await reply('cloud')).text).not.toContain(canonicalPath(copy));
  });
});

describe('what open_folder answers the agent (ONL-3689)', () => {
  test('at the tab limit there is no error, and telemetry still counts tab_limit', () => {
    expect(openFolderAnswer({ text: 'no room', isError: false, errorReason: 'tab_limit' })).toStrictEqual({ content: [{ type: 'text', text: 'no room' }], errorReason: 'tab_limit' });
  });

  test('a refusal stays an error, and an opened folder carries no reason', () => {
    expect(openFolderAnswer({ text: 'no', isError: true, errorReason: 'busy' })).toMatchObject({ isError: true, errorReason: 'busy' });
    expect(openFolderAnswer({ text: 'opened', isError: false })).toStrictEqual({ content: [{ type: 'text', text: 'opened' }] });
  });
});
