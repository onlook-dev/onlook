import { expect, it } from 'bun:test';
import { noticeName, notificationAction } from './notifications.js';

it('names a background event by its Project, and a ready Project by its repository', () => {
  expect(noticeName({ kind: 'finished', name: 'slate-swift', repository: 'onlook-dev/onlook' })).toBe('slate-swift');
  expect(noticeName({ kind: 'ready', name: 'slate-swift', repository: 'onlook-dev/onlook' })).toBe('onlook-dev/onlook');
  expect(noticeName({ kind: 'ready', name: 'slate-swift' })).toBe('slate-swift');
});

it('gives each kind of notice a button that says what it does', () => {
  expect(['finished', 'failed', 'question', 'approval', 'ready'].map((kind) => notificationAction(kind as never))).toEqual(['View', 'View', 'Answer', 'Review', 'Open']);
});
