import { describe, expect, it } from 'bun:test';
import { checkFirstPage } from './files.js';

const page = '<h1>hi</h1>';

describe("an outside agent's first page", () => {
  it('takes an index.html with files beside it, in folders too', () => {
    expect(checkFirstPage({ 'index.html': page, 'css/site.css': 'body{}' })).toEqual({ ok: true, paths: ['index.html', 'css/site.css'] });
  });

  it('needs an index.html at the top, because that is the page its Frame opens', () => {
    expect(checkFirstPage({ 'home.html': page })).toMatchObject({ ok: false });
    expect(checkFirstPage({ 'site/index.html': page })).toMatchObject({ ok: false });
    expect(checkFirstPage({})).toMatchObject({ ok: false });
  });

  it('refuses a name wrapped in quote marks, naming the plain one', () => {
    const checked = checkFirstPage({ '"index.html"': page });
    expect(checked).toMatchObject({ ok: false });
    expect(!checked.ok && checked.reason).toContain('Name it index.html');
  });

  for (const name of ['../index.html', '/tmp/index.html', 'a/../../x.html', '.git/config', 'deep/.git/hooks/post-checkout', '.env', 'config/.env.local', 'server.mjs', 'nul\0.html']) {
    it(`refuses ${JSON.stringify(name)}`, () => {
      expect(checkFirstPage({ 'index.html': page, [name]: 'x' })).toMatchObject({ ok: false });
    });
  }

  it('takes at most ten files and 1 MB in all', () => {
    const eleven = Object.fromEntries(Array.from({ length: 11 }, (_, index) => [index === 0 ? 'index.html' : `p${String(index)}.html`, page]));
    expect(checkFirstPage(eleven)).toMatchObject({ ok: false });
    expect(checkFirstPage({ 'index.html': 'x'.repeat(1_000_001) })).toMatchObject({ ok: false });
    expect(checkFirstPage({ 'index.html': 'x'.repeat(1_000_000) })).toMatchObject({ ok: true });
  });
});
