import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTempFixtures, makeDirWithFiles, makeStateRoot, makeWorkspaceRoot, restoreWorkspaceRoot } from '@studio/fixtures';
import { canonicalPath } from '../lib/canonical-path.js';
import { rememberProject, resetWorkspaceCache, workspaceRoot } from '../workspace/store.js';
import { openFolder, type OpenFolderPorts } from './open-folder.js';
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
      prepareFolder: (folder) => {
        note('prepare');
        return Promise.resolve({ ok: true, folder, changes: [] });
      },
      register: (folder) => {
        note('register');
        return Promise.resolve({ ok: true, workspacePath: folder });
      },
      ensureOpen: () => Promise.resolve({ ok: true }),
      project: () => ({ placement: 'in-place' }),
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

  test('a folder already shown in place is served and answered with the in-place lines', async () => {
    const rig = ports({ resolveProject: () => FOLDER });

    const reply = await openFolder(FOLDER, rig.ports);

    expect(rig.asked).toEqual(['serve']);
    expect(reply.text).toContain('no Start for the person to press');
  });

  test('a Project Onlook made is answered with what serves it, and nothing is served for it', async () => {
    const rig = ports({ resolveProject: () => FOLDER, project: () => ({}), isStarterServed: () => true });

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
