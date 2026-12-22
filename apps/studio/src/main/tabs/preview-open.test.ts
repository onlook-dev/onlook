import { afterAll, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import electron from 'electron';
import { framesSession } from '../frames/partition.js';
import { openPreview, tearOffPreview } from './preview.js';
import type { TabActivation } from './activation.js';
import type { TabBook } from './book.js';
import type { PreviewRecord } from './preview-state.js';

const savedFlags = process.env['STUDIO_FLAGS'];
const sender = { id: 1 } as Electron.WebContents;
const guest = { id: 20, hostWebContents: sender, session: framesSession(), isDestroyed: () => false, getURL: () => 'http://localhost:3000/' };
const lookup = spyOn(electron.webContents, 'fromId');
// The shared mock refuses real display queries, so the drop point and work areas are injected here.
let cursor = { x: 320, y: 180 };
const realScreen = { getAllDisplays: electron.screen.getAllDisplays, getCursorScreenPoint: electron.screen.getCursorScreenPoint };
Object.assign(electron.screen, {
  getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }],
  getCursorScreenPoint: () => cursor,
});
const opened = mock<TabActivation['openPreview']>(() => undefined);
const acted = mock<TabActivation['actOnPreview']>(() => undefined);
const activation = { openPreview: opened, actOnPreview: acted } as unknown as TabActivation;
const previews = new Map<string, PreviewRecord>();
/** A chip that is not in front: a tear-off reads no selection. */
const book = { tabFor: () => ({ id: 'project', workspacePath: '/project' }), selectedId: 'project', previews } as unknown as TabBook;
const open = () => openPreview(book, activation, sender, { webContentsId: 20, name: 'Home' });
const seatPreview = (placement: 'attached' | 'detached') => {
  previews.set('preview', { id: 'preview', sourceId: 'project', key: 20, surface: { placement } } as PreviewRecord);
};

beforeEach(() => {
  delete process.env['STUDIO_FLAGS'];
  lookup.mockReset(); lookup.mockReturnValue(guest as unknown as Electron.WebContents);
  cursor = { x: 320, y: 180 };
  opened.mockClear(); acted.mockClear(); previews.clear();
});
afterAll(() => {
  if (savedFlags === undefined) delete process.env['STUDIO_FLAGS']; else process.env['STUDIO_FLAGS'] = savedFlags;
  lookup.mockRestore();
  Object.assign(electron.screen, realScreen);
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

test('a tear-off of a chip that is not in front detaches it, as the menu does', () => {
  process.env['STUDIO_FLAGS'] = 'preview-window';
  seatPreview('attached');
  tearOffPreview(book, activation, 'preview');
  expect(acted.mock.calls).toEqual([['preview', { kind: 'detach' }, { by: 'drag', at: { x: 320, y: 180, width: 1100, height: 760 } }]]);
});

test('a drop outside every work area still reports a drag, and keeps the centred default', () => {
  process.env['STUDIO_FLAGS'] = 'preview-window';
  seatPreview('attached');
  cursor = { x: 9000, y: 9000 };
  tearOffPreview(book, activation, 'preview');
  expect(acted.mock.calls).toEqual([['preview', { kind: 'detach' }, { by: 'drag' }]]);
});

test('the default-off gate refuses a tear-off', () => {
  seatPreview('attached');
  tearOffPreview(book, activation, 'preview');
  expect(acted).not.toHaveBeenCalled();
});

test('refuses a tear-off for an id that names no preview', () => {
  process.env['STUDIO_FLAGS'] = 'preview-window';
  seatPreview('attached');
  tearOffPreview(book, activation, 'project');
  expect(acted).not.toHaveBeenCalled();
});

test('refuses a tear-off of a preview already in a window', () => {
  process.env['STUDIO_FLAGS'] = 'preview-window';
  seatPreview('detached');
  tearOffPreview(book, activation, 'preview');
  expect(acted).not.toHaveBeenCalled();
});
