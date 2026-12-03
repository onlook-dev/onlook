import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'bun:test';
import { makeWorkspaceRoot, restoreWorkspaceRoot } from '@studio/fixtures';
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
