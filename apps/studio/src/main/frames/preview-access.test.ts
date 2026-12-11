import { afterEach, expect, it } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { makeWorkspaceRoot, restoreWorkspaceRoot } from '@studio/fixtures';
import { createServerEntry, recordPortMeasurement, resetServerBookCache } from '../server/book.js';
import { previewPageAllows, registerPreviewPage } from './preview-access.js';
import { previewUrl } from '@studio/events';

afterEach(() => { resetServerBookCache(); restoreWorkspaceRoot(); });

it('admits only registered preview pages and http addresses without embedded credentials', () => {
  const page = {};
  expect(previewPageAllows(page, 'http://localhost:3000/')).toBe(false);
  registerPreviewPage(page, '/project');
  expect(previewPageAllows(page, 'http://localhost:3000/')).toBe(true);
  for (const url of ['file:///tmp/page.html', 'javascript:alert(1)', 'data:text/html,hello', 'http://user:secret@localhost/', 'about:blank', 'not a url']) {
    expect(previewPageAllows(page, url)).toBe(false);
    expect(previewUrl(url)).toBeUndefined();
  }
  expect(previewPageAllows({}, 'http://localhost:3000/')).toBe(false);
});

it('checks the source project port ownership on every request and redirect', () => {
  const root = makeWorkspaceRoot({ name: 'preview-ports' });
  process.env['STUDIO_WORKSPACE_ROOT'] = root;
  resetServerBookCache();
  const source = join(root, 'source');
  const other = join(root, 'other');
  mkdirSync(source); mkdirSync(other);
  const page = {};
  registerPreviewPage(page, source);
  expect(previewPageAllows(page, 'http://localhost:4173/')).toBe(true);
  const server = createServerEntry(other, { folder: other, port: 4173, ownership: 'unknown' });
  recordPortMeasurement(other, server.id, 4173, 'live');
  expect(previewPageAllows(page, 'http://localhost:4173/redirect')).toBe(false);
  expect(previewPageAllows(page, 'http://127.0.0.1:4173/')).toBe(false);
  expect(previewPageAllows(page, 'http://localhost:4174/')).toBe(true);
});
