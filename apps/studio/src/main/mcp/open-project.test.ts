import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTempFixtures, makeDirWithFiles, makeStateRoot, makeWorkspaceRoot, restoreWorkspaceRoot } from '@studio/fixtures';
import { canonicalPath } from '../lib/canonical-path.js';
import { rememberProject, resetWorkspaceCache, workspaceRoot } from '../workspace/store.js';
import { hidePanelsIn, openProject, type OpenProjectPorts } from './open-project.js';
import { filesLine } from './where.js';
import type { ToolResult } from './blank-projects.js';

const said = (reply: ToolResult): string => reply.content.map((part) => part.text).join('\n');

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
      whyNoProject: () => ({ reason: '', errorReason: 'unknown_project' }),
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
    expect(said(reply)).toContain('side panels');
  });

  test('says nothing of the panels when the order did not reach the tab', async () => {
    const reply = await openProject(PROJECT, ports(false).ports, { hidePanels: true });
    expect(said(reply)).not.toContain('side panels');
  });

  test('leaves the panels alone when not asked', async () => {
    const rig = ports(true);
    await openProject(PROJECT, rig.ports);
    expect(rig.steps).toEqual(['reveal', 'page']);
  });

  test('when the person is opening another tab, says the Project is open but not in front, and why', async () => {
    const reply = await openProject(PROJECT, ports(false, 'The person is opening another tab.').ports);
    expect(said(reply)).toBe(`Project ${PROJECT} is open. The person is opening another tab.`);
    expect(said(await openProject(PROJECT, ports(false).ports))).toBe(`Project ${PROJECT} is open in the front tab.`);
  });

  test('with no window, the order reports it reached nothing', async () => {
    expect(await hidePanelsIn(undefined, PROJECT)).toBe(false);
  });
});

describe('open_project at the tab limit (ONL-3689)', () => {
  test('opens nothing and answers without an error, while telemetry counts the limit', async () => {
    const rig = ports(false);
    const reply = await openProject(PROJECT, { ...rig.ports, ensureOpen: () => Promise.resolve({ ok: false, reason: 'ask the person to close a tab', errorReason: 'tab_limit' }) });
    expect(reply).toStrictEqual({ content: [{ type: 'text', text: 'Onlook opened nothing: ask the person to close a tab' }], errorReason: 'tab_limit' });
    expect(rig.steps).toEqual([]);
  });

  test('any other reason the tab did not open is still an error', async () => {
    const reply = await openProject(PROJECT, { ...ports(false).ports, ensureOpen: () => Promise.resolve({ ok: false, reason: 'no', errorReason: 'canvas_timeout' }) });
    expect(reply).toMatchObject({ isError: true, errorReason: 'canvas_timeout' });
  });
});

describe("open_project's reply says where the Project's files are", () => {
  test("names Onlook's copy and the folder it came from to an agent on this Mac, and not through the relay", async () => {
    const { checkout, copy } = seedCopyOfCheckout('open-project-files');
    const reply = (via: 'local' | 'cloud') => openProject(copy, { ...ports(false).ports, resolveProject: () => copy, filesLine: (cwd) => filesLine(cwd, via, () => false) });
    expect(said(await reply('local'))).toContain(`Its files are in ${canonicalPath(copy)}: Onlook's copy of ${canonicalPath(checkout)}, on branch onlook/site.`);
    expect(said(await reply('cloud'))).not.toContain(canonicalPath(checkout));
  });
});
