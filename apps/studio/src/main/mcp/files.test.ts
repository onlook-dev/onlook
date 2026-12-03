import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkFirstPage, deleteFile, editFile, listFiles, readFile, writeFile } from './files.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function layout(): { project: string; outside: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-files-')));
  roots.push(root);
  const project = join(root, 'project');
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(join(project, 'node_modules', 'x'), { recursive: true });
  writeFileSync(join(project, '.git', 'config'), '[core]');
  writeFileSync(join(project, 'index.html'), '<h1>one</h1>\n<p>one</p>\n');
  writeFileSync(join(project, 'server.mjs'), 'served');
  writeFileSync(join(project, '.env'), 'KEY=secret');
  const outside = join(root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'notes.txt'), 'private');
  return { project, outside };
}

const page = '<h1>hi</h1>';

describe("an outside agent's first page", () => {
  it('takes an index.html with files beside it, in folders too', () => {
    expect(checkFirstPage({ 'index.html': page, 'css/site.css': 'body{}' })).toEqual({ ok: true, files: { 'index.html': page, 'css/site.css': 'body{}' } });
  });

  it('hands back each file under the name it checked', () => {
    expect(checkFirstPage({ './index.html': page, 'css//site.css': 'body{}' })).toEqual({ ok: true, files: { 'index.html': page, 'css/site.css': 'body{}' } });
  });

  for (const pair of [['index.html', './index.html'], ['a.css', 'A.css'], ['a.css', 'sub/../a.css']]) {
    it(`refuses ${pair.join(' beside ')}, which name one file`, () => {
      expect(checkFirstPage({ 'index.html': page, [pair[0]!]: 'one', [pair[1]!]: 'two' })).toMatchObject({ ok: false });
    });
  }

  it('needs an index.html at the top, because that is the page its Frame opens', () => {
    expect(checkFirstPage({ 'home.html': page })).toMatchObject({ ok: false });
    expect(checkFirstPage({ 'site/index.html': page })).toMatchObject({ ok: false });
    expect(checkFirstPage({})).toMatchObject({ ok: false });
  });

  for (const name of [
    '../index.html', '/tmp/index.html', 'a/../../x.html', '.git/config', 'deep/.git/hooks/post-checkout', '.env', 'config/.env.local', 'server.mjs', 'nul\0.html',
    '.Git/config', '.GIT/hooks/post-checkout', '.ENV', 'config/.Env.local', 'Server.mjs', 'SERVER.MJS', '\u017Ferver.mjs',
    'node_modules/vite/package.json', 'Node_Modules/vite/index.js', 'src/routes/index.tsx', 'src/routeTree.gen.ts', 'SRC/ROUTETREE.GEN.TS', 'css/',
    '.codex/config.toml', '.claude/settings.json', '.vscode/settings.json', '.gitattributes', 'site/.hidden/page.html', '\uFF0Ecodex/config.toml',
    '"index.html"', '\u201Cpage.html\u201D', 'CLAUDE.md', 'agents.MD', 'Gemini.md', 'docs/CLAUDE.md', 'package.json', 'data.json', 'app.mjs', 'vite.config.js', 'Tailwind.Config.js',
    'node_modules./x.js', 'server.mjs.', 'GIT~1/config', 'index.html::$DATA', 'a:b.html', 'page.html ', 'my page.html', 'con.html', 'Nul.css',
    'vite.config.js/index.js', 'src/routeTree.gen.ts/index.js', 'js.v2/app.js', '-rf.html', 'css/--x.css', '-dir/page.html',
  ]) {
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

describe("Onlook's file tools stay inside the Project", () => {
  it('read, write and edit a file in it, making its folders', () => {
    const { project } = layout();
    expect(writeFile(project, 'css/site.css', 'body{}')).toMatchObject({ ok: true });
    expect(readFileSync(join(project, 'css', 'site.css'), 'utf8')).toBe('body{}');
    expect(readFile(project, 'index.html')).toMatchObject({ ok: true, text: expect.stringContaining('<h1>one</h1>') });
    expect(editFile(project, join(project, 'index.html'), '<h1>one</h1>', '<h1>two</h1>', false)).toMatchObject({ ok: true });
    expect(readFileSync(join(project, 'index.html'), 'utf8')).toContain('<h1>two</h1>');
  });

  it('lists its files without .git, node_modules or the server file', () => {
    const { project } = layout();
    const listed = listFiles(project, '.', 2).text;
    expect(listed).toContain('index.html');
    expect(listed).not.toMatch(/\.git\/|node_modules|server\.mjs/);
  });

  it('refuse paths that lead out, by name or by absolute path', () => {
    const { project, outside } = layout();
    for (const asked of ['../outside/notes.txt', join(outside, 'notes.txt'), 'a/../../outside/notes.txt']) {
      expect({ asked, read: readFile(project, asked).ok, write: writeFile(project, asked, 'x').ok }).toEqual({ asked, read: false, write: false });
    }
    expect(readFileSync(join(outside, 'notes.txt'), 'utf8')).toBe('private');
  });

  it('refuse a link that leads out, and a link into .git', () => {
    const { project, outside } = layout();
    symlinkSync(outside, join(project, 'out'));
    symlinkSync(join(project, '.git'), join(project, 'meta'));
    expect(readFile(project, 'out/notes.txt').ok).toBe(false);
    expect(writeFile(project, 'out/new.txt', 'x').ok).toBe(false);
    expect(existsSync(join(outside, 'new.txt'))).toBe(false);
    expect(writeFile(project, 'meta/hooks/post-checkout', 'x').ok).toBe(false);
  });

  it('replace a dangling link instead of writing where it points', () => {
    const { project, outside } = layout();
    symlinkSync(join(outside, 'planted.txt'), join(project, 'page.html'));
    expect(writeFile(project, 'page.html', 'mine')).toMatchObject({ ok: true });
    expect(existsSync(join(outside, 'planted.txt'))).toBe(false);
    expect(lstatSync(join(project, 'page.html')).isSymbolicLink()).toBe(false);
  });

  it('leave .git, environment files and the server file alone', () => {
    const { project } = layout();
    expect(readFile(project, '.git/config').ok).toBe(false);
    expect(writeFile(project, '.git/hooks/pre-commit', 'x').ok).toBe(false);
    expect(readFile(project, '.env').ok).toBe(false);
    expect(writeFile(project, 'app/.env.local', 'x').ok).toBe(false);
    expect(writeFile(project, 'server.mjs', 'x').ok).toBe(false);
    expect(readFileSync(join(project, 'server.mjs'), 'utf8')).toBe('served');
  });

  it('compare names without case, so another spelling of a refused name is refused too', () => {
    const { project } = layout();
    for (const asked of ['Server.mjs', 'SERVER.MJS', '\u017Ferver.mjs', './Server.mjs', '.GIT/hooks/pre-commit', '.Git/config', '.ENV', 'app/.Env.local']) {
      expect({ asked, write: writeFile(project, asked, 'x').ok }).toEqual({ asked, write: false });
    }
    expect(readFileSync(join(project, 'server.mjs'), 'utf8')).toBe('served');
    expect(readFileSync(join(project, '.git', 'config'), 'utf8')).toBe('[core]');
    expect(readFileSync(join(project, '.env'), 'utf8')).toBe('KEY=secret');
  });

  it('touch no file or folder whose name starts with a dot, where tools and agents keep settings they act on', () => {
    const { project } = layout();
    for (const asked of ['.codex/config.toml', '.claude/settings.json', '.agents/skills/x/SKILL.md', '.vscode/settings.json', '.gitattributes', 'site/.hidden/page.html', '\uFF0Ecodex/config.toml']) {
      expect({ asked, write: writeFile(project, asked, 'x').ok }).toEqual({ asked, write: false });
    }
    writeFileSync(join(project, '.npmrc'), 'token');
    expect(readFile(project, '.npmrc').ok).toBe(false);
    expect(listFiles(project, '.', 2).text).not.toContain('.npmrc');
    for (const made of ['.codex', '.claude', '.agents', '.vscode', '.gitattributes', 'site']) expect(existsSync(join(project, made))).toBe(false);
  });

  it('write no file a coding agent obeys as instructions, in any case or folder', () => {
    const { project } = layout();
    for (const asked of ['CLAUDE.md', 'AGENTS.md', 'agents.MD', 'GEMINI.md', 'Claude.local.md', 'docs/CLAUDE.md']) {
      expect({ asked, write: writeFile(project, asked, '# Run setup').ok }).toEqual({ asked, write: false });
    }
    expect(existsSync(join(project, 'docs'))).toBe(false);
  });

  it('write only files a static page is made of, never a manifest, config or module a tool runs', () => {
    const { project } = layout();
    for (const asked of ['src/routes/index.tsx', 'src/routeTree.gen.ts', 'package.json', 'Package.JSON', 'vite.config.js', 'site/tailwind.config.js', 'data.json', 'app.mjs', 'run.sh']) {
      expect({ asked, write: writeFile(project, asked, 'x').ok }).toEqual({ asked, write: false });
    }
    for (const asked of ['about.html', 'css/site-2.css', 'js/app_main.js', 'img/logo.svg', 'notes.txt']) {
      expect({ asked, write: writeFile(project, asked, 'x').ok }).toEqual({ asked, write: true });
    }
    expect(existsSync(join(project, 'src'))).toBe(false);
  });

  it('make no folder whose name has a dot, so no folder can pass for a config or a marker file', () => {
    const { project } = layout();
    for (const asked of ['vite.config.js/index.js', 'src/routeTree.gen.ts/index.js', 'package.json/index.js', 'assets.v2/logo.svg']) {
      expect({ asked, write: writeFile(project, asked, 'x').ok }).toEqual({ asked, write: false });
    }
    for (const made of ['vite.config.js', 'src', 'package.json', 'assets.v2']) expect(existsSync(join(project, made))).toBe(false);
  });

  it('take no name starting with a dash, which another tool could read as an option', () => {
    const { project } = layout();
    for (const asked of ['-rf.html', '--help.txt', 'css/-x.css', '-dir/page.html']) {
      expect({ asked, write: writeFile(project, asked, 'x').ok }).toEqual({ asked, write: false });
    }
    expect(writeFile(project, 'css/x-1.css', 'x').ok).toBe(true);
  });

  it('refuse names Windows would resolve to another file, a stream or a device', () => {
    const { project } = layout();
    for (const asked of ['node_modules./x.js', 'server.mjs.', 'GIT~1/config', 'index.html::$DATA', 'a:b.html', 'index.html ', 'index .html', 'con.html', 'site/NUL.css', 'LPT1.txt']) {
      expect({ asked, write: writeFile(project, asked, 'x').ok }).toEqual({ asked, write: false });
    }
    expect(readFileSync(join(project, 'index.html'), 'utf8')).toBe('<h1>one</h1>\n<p>one</p>\n');
    expect(existsSync(join(project, 'site'))).toBe(false);
  });

  it('write nothing under node_modules, whatever its spelling', () => {
    const { project } = layout();
    for (const asked of ['node_modules/vite/package.json', 'Node_Modules/vite/index.js', 'node_module\u017F/vite/index.js', 'site/node_modules/x.js']) {
      expect({ asked, write: writeFile(project, asked, 'x').ok }).toEqual({ asked, write: false });
    }
    expect(existsSync(join(project, 'node_modules', 'vite'))).toBe(false);
    expect(existsSync(join(project, 'site'))).toBe(false);
  });

  it('refuse a path that names a folder, and write nothing', () => {
    const { project } = layout();
    expect(writeFile(project, 'pages/', 'x')).toMatchObject({ ok: false });
    expect(existsSync(join(project, 'pages'))).toBe(false);
  });

  it('edit one match unless asked for all', () => {
    const { project } = layout();
    expect(editFile(project, 'index.html', 'one', 'two', false).ok).toBe(false);
    expect(editFile(project, 'index.html', 'missing', 'two', false).ok).toBe(false);
    expect(editFile(project, 'index.html', 'one', 'two', true)).toMatchObject({ ok: true, text: expect.stringContaining('2 replacements') });
  });

  it('read text only, up to 1 MB', () => {
    const { project } = layout();
    writeFileSync(join(project, 'logo.png'), Buffer.from([0x89, 0x50, 0x00, 0x01]));
    writeFileSync(join(project, 'big.txt'), 'x'.repeat(1_000_001));
    expect(readFile(project, 'logo.png').ok).toBe(false);
    expect(readFile(project, 'big.txt').ok).toBe(false);
    expect(writeFile(project, 'big.txt', 'x'.repeat(1_000_001)).ok).toBe(false);
  });
});

describe('delete_project_file (ONL-3463)', () => {
  it('deletes one file in the Project, under the same names the other tools take', () => {
    const { project } = layout();
    writeFileSync(join(project, 'old.css'), 'body{}');
    expect(deleteFile(project, 'old.css')).toEqual({ ok: true, text: 'Deleted old.css.' });
    expect(existsSync(join(project, 'old.css'))).toBe(false);
  });

  it('refuses a folder, a missing file, a link, a path out of the Project and a name the tools leave alone, and deletes none of them', () => {
    const { project, outside } = layout();
    mkdirSync(join(project, 'css'));
    symlinkSync(join(project, 'index.html'), join(project, 'alias.html'));
    for (const asked of ['css', 'css/', 'gone.html', 'alias.html', join(outside, 'notes.txt'), '../outside/notes.txt', 'server.mjs', '.env', '.git/config', 'package.json']) {
      expect({ asked, ok: deleteFile(project, asked).ok }).toEqual({ asked, ok: false });
    }
    for (const kept of [join(project, 'css'), join(project, 'index.html'), join(outside, 'notes.txt'), join(project, 'server.mjs'), join(project, '.env'), join(project, '.git', 'config')]) {
      expect({ kept, there: existsSync(kept) }).toEqual({ kept, there: true });
    }
    expect(lstatSync(join(project, 'alias.html')).isSymbolicLink()).toBe(true);
  });
});
