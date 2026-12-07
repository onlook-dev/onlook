import { expect, it } from 'bun:test';
import { projectIndex } from './projectIndex.js';

it('maps every drop around attached previews to the final Project order', () => {
  const tabs = [{ id: 'first', name: 'First' }, { id: 'preview', name: 'Home', purpose: 'preview' as const }, { id: 'second', name: 'Second' }, { id: 'third', name: 'Third' }];
  expect(projectIndex(tabs, 'first', 1)).toBe(0);
  expect(projectIndex(tabs, 'first', 3)).toBe(2);
  expect(projectIndex(tabs, 'third', 1)).toBe(1);
  expect(projectIndex(tabs, 'second', 3)).toBe(2);
  expect(projectIndex(tabs, 'third', 0)).toBe(0);
});
