import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'bun:test';
import { cleanupTempFixtures, makeDirWithFiles } from '@studio/fixtures';
import { projectPreviewUrl } from './preview-url.js';

afterAll(cleanupTempFixtures);

function project(scripts: Record<string, string> = {}, files: Record<string, string> = {}): string {
  return makeDirWithFiles({ files: { 'package.json': JSON.stringify({ scripts }), ...files } });
}

const server = (start: string) => ({ cwd: '.', start });

describe('Project Preview URL detection', () => {
  it('uses the explicit full URL before reading scripts, paths or proxy overrides', () => {
    expect(projectPreviewUrl('/does-not-exist', { cwd: '../outside', start: 'PORTLESS=0 unknown', previewUrl: 'HTTPS://WEB.LOCALHOST:443/preview?q=1#card' })).toBe('https://web.localhost/preview?q=1#card');
    expect(projectPreviewUrl(project(), { ...server('portless web vite'), previewUrl: 'invalid' })).toBeUndefined();
  });

  it('detects positional names, dotted names and safely quoted names on HTTPS 443', () => {
    const root = project();
    for (const start of ['portless web vite dev', "portless 'web' vite dev", 'portless "web" vite dev', 'portless web --no-worktree vite dev']) {
      expect(projectPreviewUrl(root, server(start)), start).toBe('https://web.localhost/');
    }
    expect(projectPreviewUrl(root, server('portless api.web pnpm start'))).toBe('https://api.web.localhost/');
    expect(projectPreviewUrl(root, server('portless web --app-port {{port}} vite dev'))).toBe('https://web.localhost/');
    expect(projectPreviewUrl(root, server('portless web --app-port=3000 vite dev'))).toBe('https://web.localhost/');
  });

  it('declines preparation that can change proxy settings while allowing a literal PATH export', () => {
    const root = project();
    for (const prepare of [
      'export PORTLESS_HTTPS=0', 'export PORTLESS_PORT=1355', 'source .env', '. ./environment.sh',
      'eval "$(tool env)"', 'prepare-environment', 'export PATH="$(prepare-path)"',
      'export PATH=/usr/bin; export PORTLESS_TLD=test', 'export PATH=/usr/bin\nexport PORTLESS_HTTPS=0',
    ]) {
      expect(projectPreviewUrl(root, server('portless web vite'), prepare), prepare).toBeUndefined();
      expect(projectPreviewUrl(root, { ...server('portless web vite'), previewUrl: 'http://web.localhost/design?q=1' }, prepare), prepare).toBe('http://web.localhost/design?q=1');
    }
    expect(projectPreviewUrl(root, server('portless web vite'), '  ')).toBe('https://web.localhost/');
    expect(projectPreviewUrl(root, server('portless web vite'), 'export PATH=\'/tools/bin\':"$PATH"')).toBe('https://web.localhost/');
  });

  it('reads literal PATH components without interpreting shell expressions', () => {
    const root = project();
    for (const prepare of ['export PATH=/usr/bin:/tools/bin', 'export PATH="$PATH":\'/tools with spaces/bin\':/usr/bin', "export PATH='/tools:bin'", "export PATH=''"]) {
      expect(projectPreviewUrl(root, server('portless web vite'), prepare), prepare).toBe('https://web.localhost/');
    }
    for (const prepare of ['export PATH=', 'export PATH=/usr/bin:', 'export PATH=:/usr/bin', 'export PATH=/usr/bin::/tools/bin', 'export PATH=\'/tools\'/bin', 'export PATH="/tools/bin"', 'export PATH=\'/tools\n/bin\'', 'export PATH=\'/tools/bin']) {
      expect(projectPreviewUrl(root, server('portless web vite'), prepare), prepare).toBeUndefined();
    }
  });

  it('bounds detection work for long preparation input', () => {
    const root = project();
    const started = performance.now();
    expect(projectPreviewUrl(root, server('portless web vite'), `export PATH=${'+:'.repeat(30000)}!`)).toBeUndefined();
    const boundary = `export PATH=${'a'.repeat(65536 - 'export PATH='.length)}`;
    expect(projectPreviewUrl(root, server('portless web vite'), boundary)).toBe('https://web.localhost/');
    expect(projectPreviewUrl(root, server('portless web vite'), `${boundary}a`)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(250);
  });

  it('requires an explicit name and disabled worktree naming for run mode', () => {
    const root = project();
    for (const start of ['portless run --name web --no-worktree vite dev', 'portless run --no-worktree --name web vite dev', 'portless run --no-worktree --name=web vite dev', 'portless run --name web --prefix "" vite dev', 'portless run --name web --prefix= vite dev']) {
      expect(projectPreviewUrl(root, server(start)), start).toBe('https://web.localhost/');
    }
    for (const start of ['portless run --name web vite dev', 'portless run vite dev', 'portless run --no-worktree vite dev', 'portless run --no-worktree --name web', 'portless run --name web --name api --no-worktree vite', 'portless run --prefix feature --name web vite', 'portless run --name web --no-worktree --prefix=feature vite']) {
      expect(projectPreviewUrl(root, server(start)), start).toBeUndefined();
    }
  });

  it('resolves npm, pnpm, yarn and bun scripts recursively from the server cwd', () => {
    const root = project({ dev: 'portless wrong vite' }, {
      'apps/web/package.json': JSON.stringify({ scripts: { dev: 'pnpm run preview', preview: 'yarn run local', local: 'bun run serve', serve: 'portless web vite dev' } }),
    });
    for (const start of ['npm run dev', 'pnpm run dev', 'yarn run dev', 'bun run dev', 'pnpm dev', 'yarn dev', 'bun dev']) {
      expect(projectPreviewUrl(root, { cwd: 'apps/web', start }), start).toBe('https://web.localhost/');
    }
  });

  it('does not infer names, run commands, follow cycles or recurse without a bound', () => {
    const scripts: Record<string, string> = { cycle: 'npm run cycle', first: 'pnpm run second', second: 'bun run first' };
    for (let depth = 0; depth < 10; depth++) scripts[`depth${depth}`] = depth === 9 ? 'portless web vite' : `npm run depth${depth + 1}`;
    const root = project(scripts);
    for (const start of ['npm run cycle', 'npm run first', 'npm run depth0', 'npm run absent', 'npm dev', 'npm run cycle -- --port 3000', 'npx portless web vite', 'portless', 'portless web', 'vite dev']) {
      expect(projectPreviewUrl(root, server(start)), start).toBeUndefined();
    }
  });

  it('rejects shell composition, environment overrides and ambiguous options or hostnames', () => {
    const root = project();
    for (const start of [
      'PORTLESS_HTTPS=0 portless web vite', 'env PORTLESS_PORT=1355 portless web vite', 'PORTLESS=0 npm run dev',
      'portless web vite && echo ok', 'portless web vite | cat', 'portless web vite &', 'portless web vite; echo ok',
      'portless web vite > output', 'portless $NAME vite', 'portless `hostname` vite', 'portless web vite\necho ok',
      'portless web vite # comment', 'portless web env vite', 'portless web --https=false vite', 'portless web vite --proxy-port 1355',
      'portless --tld test web vite', 'portless web vite --prefix feature', 'portless web vite PORTLESS_TLD=test',
      'portless -web vite', 'portless web- vite', 'portless web..api vite', 'portless WEB vite', 'portless web_test vite',
      `portless ${'a'.repeat(64)} vite`, 'portless web.localhost vite', 'portless proxy start', 'portless alias web http://localhost:3000',
    ]) expect(projectPreviewUrl(root, server(start)), start).toBeUndefined();
  });

  it('declines custom config, malformed or oversized packages and missing scripts', () => {
    const configurations: Record<string, string>[] = [
      { 'portless.json': '{}' }, { '.config/portless.json': '{}' }, { 'package.json': JSON.stringify({ portless: { proxy: false } }) },
      { 'package.json': '{' }, { 'package.json': 'null' }, { 'package.json': '[]' }, { 'package.json': ' '.repeat(1048577) },
    ];
    for (const files of configurations) expect(projectPreviewUrl(project({}, files), server('portless web vite'))).toBeUndefined();
    const root = project({}, { 'portless.json': '{}', 'apps/web/package.json': '{}' });
    expect(projectPreviewUrl(root, { cwd: 'apps/web', start: 'portless web vite' })).toBeUndefined();
    expect(projectPreviewUrl(project({}, { 'package.json': '{}' }), server('npm run dev'))).toBeUndefined();
  });

  it('refuses package reads outside the project, including symlink escapes', () => {
    const root = project();
    const outside = project({ dev: 'portless outside vite' });
    symlinkSync(outside, join(root, 'outside'));
    for (const cwd of ['../outside', outside, 'outside']) {
      expect(projectPreviewUrl(root, { cwd, start: 'npm run dev' }), cwd).toBeUndefined();
    }
    const linkedPackage = makeDirWithFiles({});
    symlinkSync(join(outside, 'package.json'), join(linkedPackage, 'package.json'));
    expect(projectPreviewUrl(linkedPackage, server('npm run dev'))).toBeUndefined();
  });

  it('declines inherited proxy environment overrides but still honors explicit URLs', () => {
    const root = project();
    const previous = process.env.PORTLESS_TLD;
    try {
      process.env.PORTLESS_TLD = 'test';
      expect(projectPreviewUrl(root, server('portless web vite'))).toBeUndefined();
      expect(projectPreviewUrl(root, { ...server('portless web vite'), previewUrl: 'https://web.test/route?q=1' })).toBe('https://web.test/route?q=1');
    } finally {
      if (previous === undefined) delete process.env.PORTLESS_TLD;
      else process.env.PORTLESS_TLD = previous;
    }
  });

  it('does not mistake package manager built-ins for shorthand script execution', () => {
    const root = project({ exec: 'portless web vite', test: 'portless web vite', build: 'portless web vite' });
    for (const start of ['pnpm exec', 'yarn exec', 'bun test', 'bun build']) {
      expect(projectPreviewUrl(root, server(start)), start).toBeUndefined();
    }
    expect(projectPreviewUrl(root, server('npm run exec'))).toBe('https://web.localhost/');
  });
});
