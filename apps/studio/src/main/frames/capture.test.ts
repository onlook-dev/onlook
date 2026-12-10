import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, spyOn } from 'bun:test';
import { localPort, urlOrigin } from '@studio/events';
import { makeWorkspaceRoot, restoreWorkspaceRoot } from '@studio/fixtures';
import * as serverBook from '../server/book.js';
import { createServerEntry, recordPortMeasurement, resetServerBookCache } from '../server/book.js';
import { frameCaptureAllows, registerFrameCapture } from './capture.js';

afterEach(() => { resetServerBookCache(); restoreWorkspaceRoot(); });

it('authorizes only its owned, live capture and revokes on cancel or release', () => {
  const root = makeWorkspaceRoot({ name: 'capture-permission' });
  process.env['STUDIO_WORKSPACE_ROOT'] = root;
  resetServerBookCache();
  const contents = { id: 901, isDestroyed: () => false } as Electron.WebContents;
  const stranger = { id: 901, isDestroyed: () => false } as Electron.WebContents;
  const owner = new AbortController();
  expect(frameCaptureAllows(contents, 'http://localhost:4173/')).toBe(false);
  const release = registerFrameCapture(contents, { id: 'capture', worktreePath: root, signal: owner.signal });
  expect(frameCaptureAllows(contents, 'http://localhost:4173/')).toBe(true);
  expect(frameCaptureAllows(stranger, 'http://localhost:4173/')).toBe(false);
  for (const url of ['file:///tmp/page.html', 'javascript:1', 'studio-artifact://artifact/pages/index.html', 'invalid']) expect(frameCaptureAllows(contents, url)).toBe(false);
  owner.abort();
  expect(frameCaptureAllows(contents, 'http://localhost:4173/')).toBe(false);
  release();
  expect(frameCaptureAllows(contents, 'https://example.com/')).toBe(false);
});

it('checks project port ownership again for every request and redirect', () => {
  const root = makeWorkspaceRoot({ name: 'capture-project-ports' });
  process.env['STUDIO_WORKSPACE_ROOT'] = root;
  resetServerBookCache();
  const worktree = join(root, 'project');
  const other = join(root, 'other');
  mkdirSync(worktree, { recursive: true });
  mkdirSync(other, { recursive: true });
  const contents = { id: 902, isDestroyed: () => false } as Electron.WebContents;
  const release = registerFrameCapture(contents, { id: 'capture', worktreePath: worktree, signal: new AbortController().signal });
  try {
    expect(frameCaptureAllows(contents, 'http://localhost:4173/')).toBe(true);
    const entry = createServerEntry(other, { folder: other, port: 4173, ownership: 'unknown' });
    recordPortMeasurement(other, entry.id, 4173, 'live');
    expect(frameCaptureAllows(contents, 'http://localhost:4173/redirect')).toBe(false);
    expect(frameCaptureAllows(contents, 'http://localhost:4174/')).toBe(true);
  } finally { release(); }
});

it.each(['https://preview.example.test/design', 'https://app.localhost/design'])('allows external captures before foreign scans but guards %s and loopback', (claimedUrl) => {
  const cwd = '/frame-capture-project';
  const contents = { id: 903, isDestroyed: () => false } as Electron.WebContents;
  const release = registerFrameCapture(contents, { id: 'capture', worktreePath: cwd, signal: new AbortController().signal });
  const claimsPage = spyOn(serverBook, 'projectClaimsPage').mockImplementation((_cwd, url) => localPort(url) !== null || urlOrigin(url) === urlOrigin(claimedUrl));
  const crossProject = spyOn(serverBook, 'portHeldByOtherProject').mockImplementation(() => { throw new Error('External captures must not scan foreign projects'); });
  try {
    for (const url of ['https://example.com/', 'https://unclaimed.example.test/design', 'http://unclaimed.localhost:4173/design']) {
      expect(frameCaptureAllows(contents, url)).toBe(true);
    }
    crossProject.mockReturnValue(true);
    for (const url of [claimedUrl, 'http://localhost:4173/redirect', 'https://127.0.0.1/', 'http://[::1]:4173/', 'http://0.0.0.0:4173/']) {
      expect(frameCaptureAllows(contents, url)).toBe(false);
    }
    crossProject.mockReturnValue(false);
    expect(frameCaptureAllows(contents, claimedUrl)).toBe(true);
    expect(frameCaptureAllows(contents, 'http://localhost:4173/redirect')).toBe(true);
  } finally {
    release();
    crossProject.mockRestore();
    claimsPage.mockRestore();
  }
});
