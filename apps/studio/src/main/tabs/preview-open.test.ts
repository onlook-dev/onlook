import { afterAll, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import electron from 'electron';
import { framesSession } from '../frames/partition.js';
import { openPreview } from './preview.js';
import type { TabActivation } from './activation.js';
import type { TabBook } from './book.js';

const savedFlags = process.env['STUDIO_FLAGS'];
const sender = { id: 1 } as Electron.WebContents;
const guest = { id: 20, hostWebContents: sender, session: framesSession(), isDestroyed: () => false, getURL: () => 'http://localhost:3000/' };
const lookup = spyOn(electron.webContents, 'fromId');
const opened = mock<TabActivation['openPreview']>(() => undefined);
const activation = { openPreview: opened } as unknown as TabActivation;
const book = { tabFor: () => ({ id: 'project', workspacePath: '/project' }), previews: new Map() } as unknown as TabBook;
const open = () => openPreview(book, activation, sender, { webContentsId: 20, name: 'Home' });

beforeEach(() => {
  delete process.env['STUDIO_FLAGS'];
  lookup.mockReset(); lookup.mockReturnValue(guest as unknown as Electron.WebContents);
  opened.mockClear();
});
afterAll(() => {
  if (savedFlags === undefined) delete process.env['STUDIO_FLAGS']; else process.env['STUDIO_FLAGS'] = savedFlags;
  lookup.mockRestore();
});

test('the default-off gate performs zero native lookups or opens', () => {
  expect(open()).toBe(false);
  expect(lookup).not.toHaveBeenCalled(); expect(opened).not.toHaveBeenCalled();
});

test('a valid request opens its source Frame exactly once', () => {
  process.env['STUDIO_FLAGS'] = 'preview-window';
  expect(open()).toBe(true);
  expect(opened.mock.calls).toEqual([['project', 20, 'Home', 'http://localhost:3000/', '/project']]);
});

for (const [name, patch] of [
  ['another Project', { hostWebContents: {} }], ['another session', { session: {} }],
  ['a closed Frame', { isDestroyed: () => true }], ['a local file', { getURL: () => 'file:///tmp/page.html' }],
] as const) {
  test(`rejects ${name} without creating a preview`, () => {
    process.env['STUDIO_FLAGS'] = 'preview-window';
    lookup.mockReturnValue({ ...guest, ...patch } as unknown as Electron.WebContents);
    expect(open()).toBe(false); expect(opened).not.toHaveBeenCalled();
  });
}
