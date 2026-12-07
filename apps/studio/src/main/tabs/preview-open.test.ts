import { afterAll, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import electron from 'electron';
import { IPC_INVOKE, type PreviewOpenRequest } from '@studio/events';
import { framesSession } from '../frames/partition.js';
import { PreviewTabs } from './preview-state.js';
import type { TabBook } from './book.js';
import type { TabWindow } from './window.js';

let open: (project: unknown, request: PreviewOpenRequest, event: { sender: Electron.WebContents }) => boolean;
mock.module('../ipc/bridge.js', () => ({
  handle: (channel: string, handler: typeof open) => { if (channel === IPC_INVOKE.previewOpen) open = handler; },
  on: () => undefined,
}));
const { composePreviews } = await import('./preview.js');
const savedFlags = process.env['STUDIO_FLAGS'];
const sender = { id: 1 } as Electron.WebContents;
const guest = { id: 20, hostWebContents: sender, session: framesSession(), isDestroyed: () => false, getURL: () => 'http://localhost:3000/' };
const lookup = spyOn(electron.webContents, 'fromId');
const opened = spyOn(PreviewTabs.prototype, 'open').mockImplementation(() => undefined);

beforeEach(() => {
  delete process.env['STUDIO_FLAGS'];
  lookup.mockReset();
  lookup.mockReturnValue(guest as unknown as Electron.WebContents);
  opened.mockClear();
  composePreviews({ setPreviewLayer: () => undefined } as unknown as TabWindow,
    { tabFor: () => ({ id: 'project' }) } as unknown as TabBook, () => undefined, () => undefined);
});
afterAll(() => {
  if (savedFlags === undefined) delete process.env['STUDIO_FLAGS']; else process.env['STUDIO_FLAGS'] = savedFlags;
  lookup.mockRestore(); opened.mockRestore();
});

test('the default-off gate performs zero native lookups or opens', () => {
  expect(open({}, { webContentsId: 20, name: 'Home' }, { sender })).toBe(false);
  expect(lookup).not.toHaveBeenCalled();
  expect(opened).not.toHaveBeenCalled();
});

test('a valid request opens the owned Frame URL exactly once', () => {
  process.env['STUDIO_FLAGS'] = 'preview-window';
  expect(open({}, { webContentsId: 20, name: 'Home' }, { sender })).toBe(true);
  expect(opened.mock.calls).toEqual([['project', 20, 'Home', 'http://localhost:3000/']]);
});

for (const [name, patch] of [
  ['another Project', { hostWebContents: {} }],
  ['another session', { session: {} }],
  ['a closed Frame', { isDestroyed: () => true }],
  ['a local file', { getURL: () => 'file:///tmp/page.html' }],
] as const) {
  test(`rejects ${name} without creating a preview`, () => {
    process.env['STUDIO_FLAGS'] = 'preview-window';
    lookup.mockReturnValue({ ...guest, ...patch } as unknown as Electron.WebContents);
    expect(open({}, { webContentsId: 20, name: 'Home' }, { sender })).toBe(false);
    expect(opened).not.toHaveBeenCalled();
  });
}
