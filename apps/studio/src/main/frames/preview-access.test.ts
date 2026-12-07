import { expect, it } from 'bun:test';
import { previewPageAllows, registerPreviewPage } from './preview-access.js';
import { previewUrl } from '@studio/events';

it('admits only registered preview pages and http addresses without embedded credentials', () => {
  const page = {};
  expect(previewPageAllows(page, 'http://localhost:3000/')).toBe(false);
  registerPreviewPage(page);
  expect(previewPageAllows(page, 'http://localhost:3000/')).toBe(true);
  for (const url of ['file:///tmp/page.html', 'javascript:alert(1)', 'data:text/html,hello', 'http://user:secret@localhost/', 'about:blank', 'not a url']) {
    expect(previewPageAllows(page, url)).toBe(false);
    expect(previewUrl(url)).toBeUndefined();
  }
  expect(previewPageAllows({}, 'http://localhost:3000/')).toBe(false);
});
