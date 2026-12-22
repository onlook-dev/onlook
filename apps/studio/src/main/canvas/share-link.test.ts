import { expect, it } from 'bun:test';
import { safeLink, safeSnapshot } from './share-link.js';

it('admits only an https URL that carries no credentials', () => {
  expect(safeLink({ url: 'https://example.test/s/one', publishedRevision: 'r1' })).toEqual({ url: 'https://example.test/s/one', publishedRevision: 'r1' });
  expect(safeLink({ url: 'http://example.test/s/one', publishedRevision: 'r1' })).toBeUndefined();
  expect(safeLink({ url: 'https://person:secret@example.test/s/one', publishedRevision: 'r1' })).toBeUndefined();
  expect(safeLink({ url: 'https://person@example.test/s/one', publishedRevision: 'r1' })).toBeUndefined();
  expect(safeLink({ url: 'file:///tmp/one', publishedRevision: 'r1' })).toBeUndefined();
  expect(safeLink({ url: 'not a url', publishedRevision: 'r1' })).toBeUndefined();
  expect(safeLink(undefined)).toBeUndefined();
});

it('turns a shared phase with an unusable URL into a publish failure', () => {
  expect(safeSnapshot({ phase: 'shared', url: 'http://example.test/s/one', publishedRevision: 'r1' })).toEqual({ phase: 'failed', issue: 'publish' });
  expect(safeSnapshot({ phase: 'updating', live: { url: 'http://example.test/s/one', publishedRevision: 'r1' } })).toEqual({ phase: 'failed', issue: 'publish' });
});

it('keeps a usable link, its issue, and the findings it knows', () => {
  expect(safeSnapshot({ phase: 'shared', url: 'https://example.test/s/one', publishedRevision: 'r1', issue: 'stop' }))
    .toEqual({ phase: 'shared', url: 'https://example.test/s/one', publishedRevision: 'r1', issue: 'stop' });
  expect(safeSnapshot({ phase: 'needs-review', findings: ['machine-path', 'nonsense' as 'local-address'], live: { url: 'https://example.test/s/one', publishedRevision: 'r1' } }))
    .toEqual({ phase: 'needs-review', findings: ['machine-path'], live: { url: 'https://example.test/s/one', publishedRevision: 'r1' } });
  expect(safeSnapshot({ phase: 'disabled', reason: 'disabled-by-onlook' })).toEqual({ phase: 'disabled', reason: 'disabled-by-onlook' });
  expect(safeSnapshot({ phase: 'taken-down' })).toEqual({ phase: 'taken-down' });
});
