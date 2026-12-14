import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTempFixtures, makeDirWithFiles, makeStateRoot, makeWorkspaceRoot, restoreWorkspaceRoot } from '@studio/fixtures';
import { canonicalPath } from '../lib/canonical-path.js';
import { rememberProject, resetWorkspaceCache, workspaceRoot } from '../workspace/store.js';
import { hidePanelsIn, openProject, type OpenProjectPorts } from './open-project.js';
import { filesLine } from './where.js';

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

const PROJECT = '/srv/work/site';

function ports(hidden: boolean, held: string | null = null): { ports: OpenProjectPorts; steps: string[] } {
  const steps: string[] = [];
  return {
    steps,
    ports: {
      resolveProject: () => PROJECT,
      noProjectText: () => '',
      ensureOpen: () => Promise.resolve({ ok: true }),
      reveal: () => {
        steps.push('reveal');
        return held;
      },
      hidePanels: (cwd) => {
        steps.push(`hide ${cwd}`);
        return Promise.resolve(hidden);
      },
      onOpen: () => {
        steps.push('page');
        return Promise.resolve('');
      },
      filesLine: () => undefined,
    },
  };
}

describe('open_project with hide_panels (ONL-3492)', () => {
  test('closes the panels after the tab is in front and before the page is put up, and says so', async () => {
    const rig = ports(true);
    const reply = await openProject(PROJECT, rig.ports, { hidePanels: true });
    expect(rig.steps).toEqual(['reveal', `hide ${PROJECT}`, 'page']);
    expect(reply.text).toContain('side panels');
  });

  test('says nothing of the panels when the order did not reach the tab', async () => {
    const reply = await openProject(PROJECT, ports(false).ports, { hidePanels: true });
    expect(reply.text).not.toContain('side panels');
  });

  test('leaves the panels alone when not asked', async () => {
    const rig = ports(true);
    await openProject(PROJECT, rig.ports);
    expect(rig.steps).toEqual(['reveal', 'page']);
  });

  test('when the person is opening another tab, says the Project is open but not in front, and why', async () => {
    const reply = await openProject(PROJECT, ports(false, 'The person is opening another tab.').ports);
    expect(reply.text).toBe(`Project ${PROJECT} is open. The person is opening another tab.`);
    expect((await openProject(PROJECT, ports(false).ports)).text).toBe(`Project ${PROJECT} is open in the front tab.`);
  });

  test('with no window, the order reports it reached nothing', async () => {
    expect(await hidePanelsIn(undefined, PROJECT)).toBe(false);
  });
});

describe("open_project's reply says where the Project's files are", () => {
  test("names Onlook's copy and the folder it came from to an agent on this Mac, and not through the relay", async () => {
    const { checkout, copy } = seedCopyOfCheckout('open-project-files');
    const reply = (via: 'local' | 'cloud') => openProject(copy, { ...ports(false).ports, resolveProject: () => copy, filesLine: (cwd) => filesLine(cwd, via, () => false) });
    expect((await reply('local')).text).toContain(`Its files are in ${canonicalPath(copy)}: Onlook's copy of ${canonicalPath(checkout)}, on branch onlook/site.`);
    expect((await reply('cloud')).text).not.toContain(canonicalPath(checkout));
  });
});
