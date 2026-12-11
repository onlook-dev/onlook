import { afterAll, afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupTempFixtures, makeStateRoot, makeWorkspaceRoot, restoreWorkspaceRoot } from '@studio/fixtures';
import { emptyRecord, setupState, versionDefinition } from '../project-setup/state.js';
import { createServerEntry, resetServerBookCache } from '../server/book.js';
import { blankWithoutHistory, claimBlankBucket } from '../workspace/blank.js';
import { rememberProject, resetWorkspaceCache } from '../workspace/store.js';
import { REACT_ADAPTER } from '../starter/adapters/react.js';
import { STATIC_ADAPTER } from '../starter/adapters/static.js';
import { STARTER_SERVER_FILE } from '../starter/scaffold.js';
import { fileToolsReach, imageInsideProject, madeBlank, servedAsPlainPage, whyNoFileTools } from './inside.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function layout(): { project: string; outside: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-inside-')));
  roots.push(root);
  const project = join(root, 'project');
  mkdirSync(join(project, 'art'), { recursive: true });
  writeFileSync(join(project, 'art', 'hero.png'), 'png');
  writeFileSync(join(root, 'photo.png'), 'png');
  return { project, outside: join(root, 'photo.png') };
}

describe('where an outside agent may put a picture on the canvas from', () => {
  it('a file inside the Project, named relative or absolute', () => {
    const { project } = layout();
    expect(imageInsideProject(project, 'art/hero.png')).toBe(join(project, 'art', 'hero.png'));
    expect(imageInsideProject(project, join(project, 'art', 'hero.png'))).toBe(join(project, 'art', 'hero.png'));
  });

  it('not a file outside it, by path, by climbing out, or through a link inside it', () => {
    const { project, outside } = layout();
    symlinkSync(outside, join(project, 'art', 'link.png'));
    expect(imageInsideProject(project, outside)).toBeUndefined();
    expect(imageInsideProject(project, '../photo.png')).toBeUndefined();
    expect(imageInsideProject(project, 'art/link.png')).toBeUndefined();
  });
});

describe("which Projects a cloud agent's file tools reach", () => {
  afterAll(() => {
    restoreWorkspaceRoot();
    cleanupTempFixtures();
  });

  it('a Project Onlook made blank, and not a copy of the person\'s own work or an unknown folder', () => {
    const root = makeWorkspaceRoot({ name: 'mcp-made-blank' });
    process.env['STUDIO_WORKSPACE_ROOT'] = root;
    resetWorkspaceCache();
    const claimed = claimBlankBucket();
    if (!claimed.ok) throw new Error('bucket not claimed');
    const blank = blankWithoutHistory(claimed.claim);
    mkdirSync(blank.workspacePath);
    rememberProject(blank);
    const imported = join(root, 'github-com-someone-site', 'teal-wren');
    mkdirSync(imported, { recursive: true });
    rememberProject({ ...blank, origin: undefined, workspacePath: imported, sourcePath: join(root, 'site'), sourceRepoRoot: join(root, 'site'), repoIdentity: 'github.com/someone/site', workspaceName: 'teal-wren' });
    expect(madeBlank(blank.workspacePath)).toBe(true);
    expect(madeBlank(imported)).toBe(false);
    expect(madeBlank(join(root, 'nowhere'))).toBe(false);
    expect([whyNoFileTools(imported, 'cloud'), whyNoFileTools(join(root, 'nowhere'), 'cloud')]).toEqual(['copy', 'unknown']);
  });

  const enteringStateRoot = process.env['STUDIO_STATE_ROOT'];
  afterAll(() => {
    if (enteringStateRoot === undefined) delete process.env['STUDIO_STATE_ROOT'];
    else process.env['STUDIO_STATE_ROOT'] = enteringStateRoot;
    setupState.reset();
  });

  const staticServer = STATIC_ADAPTER.files()[STARTER_SERVER_FILE]!;
  const savedSetup = () => ({ ...emptyRecord(), saved: versionDefinition({ prepare: '', install: { script: '', inputs: ['package.json'], outputs: ['node_modules'] }, servers: [{ id: 'web', cwd: '.', start: 'npm run dev', port: 5173 }] }) });

  function blankProject(serverFile: string, extra: Record<string, string> = {}, served = true): string {
    const root = makeWorkspaceRoot({ name: 'mcp-file-tools-reach' });
    process.env['STUDIO_WORKSPACE_ROOT'] = root;
    process.env['STUDIO_STATE_ROOT'] = makeStateRoot({ name: 'mcp-file-tools-state' });
    resetWorkspaceCache();
    resetServerBookCache();
    setupState.reset();
    const claimed = claimBlankBucket();
    if (!claimed.ok) throw new Error('bucket not claimed');
    const blank = blankWithoutHistory(claimed.claim);
    mkdirSync(blank.workspacePath);
    writeFileSync(join(blank.workspacePath, STARTER_SERVER_FILE), serverFile);
    for (const [path, content] of Object.entries(extra)) {
      mkdirSync(join(blank.workspacePath, path, '..'), { recursive: true });
      writeFileSync(join(blank.workspacePath, path), content);
    }
    rememberProject(blank);
    if (served) createServerEntry(blank.workspacePath, { folder: blank.workspacePath, port: 4100, ownership: 'studio-started' });
    return blank.workspacePath;
  }

  it('reach a blank Project on the plain-page starter, whose files Onlook only serves', () => {
    expect(fileToolsReach(blankProject(staticServer), 'cloud')).toBe(true);
  });

  it('not a blank Project whose starter Onlook retired for a dev server of its own', () => {
    expect(fileToolsReach(blankProject(staticServer, {}, false), 'cloud')).toBe(false);
  });

  it('not a blank Project with a saved setup, which Onlook runs on the next open', () => {
    const cwd = blankProject(staticServer);
    setupState.write(cwd, savedSetup());
    expect(fileToolsReach(cwd, 'cloud')).toBe(false);
  });

  it('not a blank Project whose setup record Onlook could not read', () => {
    const cwd = blankProject(staticServer);
    writeFileSync(join(process.env['STUDIO_STATE_ROOT']!, 'project-setup.json'), '{ not json');
    setupState.reset();
    expect(fileToolsReach(cwd, 'cloud')).toBe(false);
  });

  it('not a blank Project with a package.json, which a build or package manager runs', () => {
    expect(fileToolsReach(blankProject(staticServer, { 'package.json': '{"scripts":{"dev":"vite"}}' }), 'cloud')).toBe(false);
  });

  it('not a blank Project turned into a Vite app on the plain-page server, by its package.json alone', () => {
    expect(fileToolsReach(blankProject(staticServer, { 'vite.config.ts': 'export default {}', 'package.json': '{"scripts":{"dev":"vite"}}' }), 'cloud')).toBe(false);
  });

  it('not a blank Project turned into a Vite app on the plain-page server, by its saved setup alone', () => {
    const cwd = blankProject(staticServer, { 'vite.config.ts': 'export default {}' });
    setupState.write(cwd, savedSetup());
    expect(fileToolsReach(cwd, 'cloud')).toBe(false);
  });

  it('a Project it reached stops being reached once a package.json appears mid-session', () => {
    const cwd = blankProject(staticServer);
    expect(fileToolsReach(cwd, 'cloud')).toBe(true);
    writeFileSync(join(cwd, 'package.json'), '{}');
    expect(fileToolsReach(cwd, 'cloud')).toBe(false);
  });

  it('not a blank Project on the React starter, whose files Onlook runs as code', () => {
    const react = REACT_ADAPTER.files();
    const cwd = blankProject(react[STARTER_SERVER_FILE]!, { 'src/routeTree.gen.ts': react['src/routeTree.gen.ts']!, 'src/routes/index.tsx': 'x' });
    expect(madeBlank(cwd)).toBe(true);
    expect(fileToolsReach(cwd, 'cloud')).toBe(false);
  });

  it('not a blank Project whose server file is no longer Onlook\'s', () => {
    expect(fileToolsReach(blankProject('planted'), 'cloud')).toBe(false);
  });

  it('a local agent reaches every Project Onlook holds, where a cloud agent reaches only those Onlook serves as a plain page', () => {
    const withPackage = blankProject(staticServer, { 'package.json': '{}' });
    const root = process.env['STUDIO_WORKSPACE_ROOT']!;
    const copy = join(root, 'github-com-someone-site', 'teal-wren');
    mkdirSync(copy, { recursive: true });
    rememberProject({ ...blankWithoutHistory(claimedBucket()), origin: undefined, workspacePath: copy, sourcePath: join(root, 'site'), sourceRepoRoot: join(root, 'site'), repoIdentity: 'github.com/someone/site', workspaceName: 'teal-wren' });
    const reached = (via: 'local' | 'cloud' | undefined) => [withPackage, copy, join(root, 'nowhere')].map((cwd) => fileToolsReach(cwd, via));
    expect({ local: reached('local'), cloud: reached('cloud'), unnamed: reached(undefined) }).toEqual({ local: [true, true, false], cloud: [false, false, false], unnamed: [false, false, false] });
    expect([servedAsPlainPage(withPackage), servedAsPlainPage(copy)]).toEqual([false, false]);
  });
});

function claimedBucket() {
  const claimed = claimBlankBucket();
  if (!claimed.ok) throw new Error('bucket not claimed');
  return claimed.claim;
}
