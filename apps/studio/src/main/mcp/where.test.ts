import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { WorkspaceCreated } from '@studio/events';
import { cleanupTempFixtures, makeDirWithFiles, makeStateRoot, makeWorkspaceRoot, restoreWorkspaceRoot } from '@studio/fixtures';
import { canonicalPath } from '../lib/canonical-path.js';
import { rememberProject, resetWorkspaceCache, workspaceRoot } from '../workspace/store.js';
import { elsewhere, filesLine, otherProjectsOf, othersParagraph, placeOf, projectKind, type ProjectPlace } from './where.js';

const enteringStateRoot = process.env['STUDIO_STATE_ROOT'];
const closed = () => false;
let checkout: string;
let copy: string;
let outside: string;
let blank: string;
let blankDuplicate: string;

function project(workspacePath: string, overrides: Partial<WorkspaceCreated>): WorkspaceCreated {
  mkdirSync(workspacePath, { recursive: true });
  return {
    workspacePath,
    workspaceName: basename(workspacePath),
    branchName: 'onlook/site',
    baseBranch: 'main',
    sourceRepoName: 'site',
    sourcePath: checkout,
    sourceRepoRoot: checkout,
    repoIdentity: 'github.com/a/site',
    copiedEnvFiles: [],
    ...overrides,
  };
}

beforeAll(() => {
  process.env['STUDIO_WORKSPACE_ROOT'] = makeWorkspaceRoot({ name: 'where-root' });
  process.env['STUDIO_STATE_ROOT'] = makeStateRoot({ name: 'where-state' });
  resetWorkspaceCache();
  checkout = makeDirWithFiles({ name: 'where-checkout' });
  copy = join(workspaceRoot(), 'github.com-a-site', 'site-a1');
  outside = join(makeDirWithFiles({ name: 'where-outside' }), 'site-feature');
  blank = join(workspaceRoot(), 'blank-pocket', 'pocket');
  blankDuplicate = join(workspaceRoot(), 'blank-pocket', 'pocket-2');
  rememberProject(project(checkout, { placement: 'in-place', branchName: 'main' }));
  rememberProject(project(copy, { origin: 'imported' }));
  rememberProject(project(outside, { branchName: 'feature' }));
  const blankSource = join(workspaceRoot(), 'blank-pocket', 'source');
  rememberProject(project(blank, { origin: 'blank', repoIdentity: 'blank/pocket', sourcePath: blankSource, sourceRepoRoot: blankSource }));
  rememberProject(project(blankDuplicate, { origin: 'duplicate', heldOrigin: 'blank', repoIdentity: 'blank/pocket', sourcePath: blankSource, sourceRepoRoot: blankSource }));
});

afterAll(() => {
  restoreWorkspaceRoot();
  if (enteringStateRoot === undefined) delete process.env['STUDIO_STATE_ROOT'];
  else process.env['STUDIO_STATE_ROOT'] = enteringStateRoot;
  cleanupTempFixtures();
});

describe('where a Project keeps its files', () => {
  it("names a folder shown in place, Onlook's copy, a worktree outside Onlook's projects folder, and a Project Onlook made", () => {
    expect(placeOf(checkout, closed)?.kind).toBe('in-place');
    expect(placeOf(copy, closed)?.kind).toBe('copy');
    expect(placeOf(outside, closed)?.kind).toBe('worktree');
    expect(placeOf(blank, closed)?.kind).toBe('made-in-onlook');
  });

  it('says a folder is not on a branch when it has no branch name (ONL-3671)', () => {
    const place: ProjectPlace = { project: '/srv/work/site', name: 'site', branch: '', kind: 'in-place', repoIdentity: 'github.com/a/site', source: '/srv/work/site', openInTab: false };
    expect(othersParagraph('/srv/work/other', [place])).toContain('a folder shown in place, not on a branch\n');
  });

  it('calls a Duplicate of a blank Project one Onlook made, not a copy of another folder', () => {
    expect(placeOf(blankDuplicate, closed)?.kind).toBe('made-in-onlook');
    expect(projectKind({ origin: 'duplicate', heldOrigin: 'copied' }, true)).toBe('copy');
  });

  it("finds Onlook's copies of the folder an agent opened, by repository or by the folder they were copied from", () => {
    const place = (overrides: Partial<ProjectPlace>): ProjectPlace => ({ project: '/srv/work/site', name: 'site', branch: 'main', kind: 'in-place', repoIdentity: 'github.com/a/site', source: '/srv/work/site', openInTab: false, ...overrides });
    const opened = place({});
    const worktree = place({ project: '/Onlook/site-a1', kind: 'copy', branch: 'onlook/site' });
    const files = place({ project: '/Onlook/site-b2', kind: 'copy', repoIdentity: 'copied/srv-work-site' });
    const unrelated = place({ project: '/Onlook/other', kind: 'copy', repoIdentity: 'github.com/a/other', source: '/srv/work/other' });
    expect(otherProjectsOf(opened, [opened, worktree, files, unrelated]).map((other) => other.project)).toEqual(['/Onlook/site-a1', '/Onlook/site-b2']);
    expect(othersParagraph('/srv/work/site', [])).toBeUndefined();
  });

  it("tells an agent on this Mac the other Projects of the person's repository, and a relayed agent nothing", () => {
    const paragraph = elsewhere(checkout, 'local', closed);
    expect(paragraph).toContain(`${canonicalPath(copy)}, Onlook's copy of ${canonicalPath(checkout)}`);
    expect(paragraph).toContain(`${canonicalPath(outside)}, a git worktree of ${canonicalPath(checkout)} outside Onlook's projects folder`);
    expect(paragraph).not.toContain(canonicalPath(blank));
    expect(elsewhere(checkout, 'cloud', closed)).toBeUndefined();
  });

  it('gives a relayed agent no line naming the folder a copy came from', () => {
    expect(filesLine(copy, 'local', closed)).toContain(`Onlook's copy of ${canonicalPath(checkout)}`);
    expect(filesLine(copy, 'cloud', closed)).toBeUndefined();
  });
});
