import * as fs from 'node:fs';
import { mkdirSync, renameSync, symlinkSync, unlinkSync, utimesSync, writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it, spyOn } from 'bun:test';
import { cleanupTempFixtures, makeDirWithFiles } from '@studio/fixtures';
import type { PreviewClaim, ProjectSetupDefinition, VersionedProjectSetup } from '@studio/events';
import { createPreviewResolver } from './preview-url.js';

afterAll(cleanupTempFixtures);

function project(scripts: Record<string, string> = {}, files: Record<string, string> = {}): string {
  return makeDirWithFiles({ files: { 'package.json': JSON.stringify({ scripts }), ...files } });
}

const server = (start: string) => ({ cwd: '.', start });
type SetupServer = Pick<ProjectSetupDefinition['servers'][number], 'cwd' | 'start' | 'previewUrl'>;

function savedSetup(server: SetupServer, prepare = '', revision = 'revision-1'): VersionedProjectSetup {
  return {
    revision,
    definition: {
      prepare,
      install: { script: '', inputs: [], outputs: [] },
      servers: [{ id: 'web', port: 3000, ...server }],
    },
  };
}

function projectPreviewUrl(root: string, server: SetupServer, prepare = '', env: NodeJS.ProcessEnv = {}): string | undefined {
  const claim = createPreviewResolver().resolve(root, savedSetup(server, prepare), 3000, env);
  return claim.kind === 'port' ? undefined : claim.url;
}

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

  it('declines injected proxy environment overrides but still honors explicit URLs', () => {
    const root = project();
    for (const env of [{ PORTLESS_TLD: 'test' }, { PORTLESS: '0' }, { PORTLESS_HTTPS: '' }, { PORTLESS_PORT: undefined }]) {
      expect(projectPreviewUrl(root, server('portless web vite'), '', env)).toBeUndefined();
      expect(projectPreviewUrl(root, { ...server('portless web vite'), previewUrl: 'https://web.test/route?q=1' }, '', env)).toBe('https://web.test/route?q=1');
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

describe('Preview resolver snapshots', () => {
  const detected = (port = 3000, name = 'web'): PreviewClaim => ({ kind: 'detected', port, url: `https://${name}.localhost/` });
  const fallback = (port = 3000): PreviewClaim => ({ kind: 'port', port });

  it('returns typed manual, detected and port claims using only the supplied environment', () => {
    const root = project();
    const resolver = createPreviewResolver();
    const saved = savedSetup(server('portless web vite'));
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
    expect(resolver.resolve(root, saved, 3000, undefined)).toEqual(fallback());
    expect(resolver.resolve(root, null, 3000, {})).toEqual(fallback());
    expect(resolver.resolve(root, saved, 4000, {})).toEqual(fallback(4000));
    const manual = savedSetup({ cwd: '../outside', start: 'unknown', previewUrl: 'HTTPS://WEB.TEST:443/route?q=1#card' }, 'source .env');
    expect(resolver.resolve('/does-not-exist', manual, 3000, undefined)).toEqual({ kind: 'manual', port: 3000, url: 'https://web.test/route?q=1#card' } as const);
    manual.definition.servers[0]!.previewUrl = 'invalid';
    expect(resolver.resolve(root, manual, 3000, {})).toEqual(fallback());
  });

  it('skips package reads for manual overrides and already-disqualified detection', () => {
    const root = project();
    const outside = project();
    const resolver = createPreviewResolver();
    const saved = savedSetup(server('portless web vite'));
    const manual = savedSetup({ ...server('unknown'), previewUrl: 'https://manual.test/' });
    const reader = spyOn(fs, 'readFileSync');
    try {
      expect(resolver.resolve(root, manual, 3000, undefined, root)).toEqual({ kind: 'manual', port: 3000, url: 'https://manual.test/' } as const);
      expect(resolver.resolve(root, manual, 3000, {}, outside)).toEqual(fallback());
      expect(resolver.resolve(root, manual, 4000, {}, root)).toEqual(fallback(4000));
      manual.definition.servers[0]!.previewUrl = 'invalid';
      expect(resolver.resolve(root, manual, 3000, {}, root)).toEqual(fallback());
      expect(resolver.resolve(root, saved, 3000, undefined)).toEqual(fallback());
      expect(resolver.resolve(root, saved, 3000, { PORTLESS_TLD: 'test' })).toEqual(fallback());
      expect(resolver.resolve(root, saved, 3000, { PORTLESS: undefined })).toEqual(fallback());
      saved.definition.prepare = 'source .env';
      expect(resolver.resolve(root, saved, 3000, {})).toEqual(fallback());
      expect(resolver.resolve(root, null, 3000, {})).toEqual(fallback());
      expect(reader).not.toHaveBeenCalled();
      saved.definition.prepare = '';
      expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
      expect(reader).toHaveBeenCalledTimes(1);
    } finally {
      reader.mockRestore();
    }
  });

  it('does not retain cached detection across manual or disqualified results', () => {
    const root = project();
    const resolver = createPreviewResolver();
    const saved = savedSetup(server('portless web vite'));
    const parser = spyOn(JSON, 'parse');
    try {
      expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
      expect(parser).toHaveBeenCalledTimes(1);
      saved.definition.servers[0]!.previewUrl = 'https://manual.test/';
      expect(resolver.resolve(root, saved, 3000, undefined)).toEqual({ kind: 'manual', port: 3000, url: 'https://manual.test/' } as const);
      delete saved.definition.servers[0]!.previewUrl;
      expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
      expect(parser).toHaveBeenCalledTimes(2);
      expect(resolver.resolve(root, saved, 3000, undefined)).toEqual(fallback());
      expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
      expect(parser).toHaveBeenCalledTimes(3);
      saved.definition.prepare = 'source .env';
      expect(resolver.resolve(root, saved, 3000, {})).toEqual(fallback());
      saved.definition.prepare = '';
      expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
      expect(parser).toHaveBeenCalledTimes(4);
      expect(resolver.resolve(root, saved, 3000, { PORTLESS_HTTPS: '0' })).toEqual(fallback());
      expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
      expect(parser).toHaveBeenCalledTimes(5);
      expect(resolver.resolve(root, saved, 3000, {}, join(root, 'missing-folder'))).toEqual(fallback());
      expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
      expect(parser).toHaveBeenCalledTimes(6);
    } finally {
      parser.mockRestore();
    }
  });

  it('keys the full saved definition, revision and preparation without relying on object identity', () => {
    const root = project();
    const resolver = createPreviewResolver();
    const saved = savedSetup(server('portless web vite'));
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
    expect(resolver.resolve(root, structuredClone(saved), 3000, {})).toEqual(detected());
    saved.revision = 'revision-2';
    saved.definition.servers[0]!.start = 'portless api vite';
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected(3000, 'api'));
    saved.definition.servers[0]!.start = 'portless web vite';
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
    saved.definition.prepare = 'export PORTLESS_TLD=test';
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(fallback());
    saved.definition.prepare = 'export PATH=/tools/bin:"$PATH"';
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
    saved.definition.servers[0]!.previewUrl = 'https://manual.test/route';
    expect(resolver.resolve(root, saved, 3000, {})).toEqual({ kind: 'manual', port: 3000, url: 'https://manual.test/route' } as const);
  });

  it('recaptures files before reusing one cached answer and invalidates it by revision and lifecycle', () => {
    const root = project();
    const otherRoot = project();
    const resolver = createPreviewResolver();
    const saved = savedSetup(server('portless web vite'));
    const parser = spyOn(JSON, 'parse');
    const reader = spyOn(fs, 'readFileSync');
    try {
      resolver.resolve(root, saved, 3000, {});
      expect(parser).toHaveBeenCalledTimes(1);
      expect(reader).toHaveBeenCalledTimes(1);
      resolver.resolve(root, structuredClone(saved), 3000, {});
      expect(parser).toHaveBeenCalledTimes(1);
      expect(reader).toHaveBeenCalledTimes(2);
      saved.revision = 'revision-2';
      resolver.resolve(root, saved, 3000, {});
      expect(parser).toHaveBeenCalledTimes(2);
      saved.definition.install.script = 'npm install';
      resolver.resolve(root, saved, 3000, {});
      expect(parser).toHaveBeenCalledTimes(3);
      resolver.forget(otherRoot);
      resolver.resolve(root, saved, 3000, {});
      expect(parser).toHaveBeenCalledTimes(3);
      resolver.forget(root);
      resolver.resolve(root, saved, 3000, {});
      expect(parser).toHaveBeenCalledTimes(4);
      resolver.clear();
      resolver.resolve(root, saved, 3000, {});
      expect(parser).toHaveBeenCalledTimes(5);
      resolver.resolve(otherRoot, saved, 3000, {});
      expect(parser).toHaveBeenCalledTimes(6);
      resolver.resolve(root, saved, 3000, {});
      expect(parser).toHaveBeenCalledTimes(7);
    } finally {
      parser.mockRestore();
      reader.mockRestore();
    }
  });

  it('recaptures additions, removals and changes to injected proxy variables', () => {
    const root = project();
    const resolver = createPreviewResolver();
    const saved = savedSetup(server('portless web vite'));
    const env: NodeJS.ProcessEnv = { PATH: '/tools/bin' };
    expect(resolver.resolve(root, saved, 3000, env)).toEqual(detected());
    env.PORTLESS_TLD = 'test';
    expect(resolver.resolve(root, saved, 3000, env)).toEqual(fallback());
    env.PORTLESS_TLD = '';
    expect(resolver.resolve(root, saved, 3000, env)).toEqual(fallback());
    delete env.PORTLESS_TLD;
    expect(resolver.resolve(root, saved, 3000, env)).toEqual(detected());
    env.PORTLESS = undefined;
    expect(resolver.resolve(root, saved, 3000, env)).toEqual(fallback());
    delete env.PORTLESS;
    expect(resolver.resolve(root, saved, 3000, env)).toEqual(detected());
    expect(resolver.resolve(root, saved, 3000, undefined)).toEqual(fallback());
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
  });

  it('requires both port and folder when servers share a working directory', () => {
    const root = project();
    const resolver = createPreviewResolver();
    const saved = savedSetup({ ...server('portless web vite'), previewUrl: 'https://web.test/' });
    saved.definition.servers.push({ id: 'api', cwd: '.', start: 'portless api vite', port: 4000, previewUrl: 'https://api.test/' });
    expect(resolver.resolve(root, saved, 3000, {}, root)).toEqual({ kind: 'manual', port: 3000, url: 'https://web.test/' } as const);
    expect(resolver.resolve(root, saved, 4000, {}, root)).toEqual({ kind: 'manual', port: 4000, url: 'https://api.test/' } as const);
    expect(resolver.resolve(root, saved, 5000, {}, root)).toEqual(fallback(5000));
  });

  it('keys package contents rather than timestamps or size', () => {
    const root = project({ dev: 'portless web vite' });
    const resolver = createPreviewResolver();
    const saved = savedSetup(server('npm run dev'));
    const path = join(root, 'package.json');
    const before = statSync(path);
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
    writeFileSync(path, JSON.stringify({ scripts: { dev: 'portless api vite' } }));
    utimesSync(path, before.atime, before.mtime);
    expect(statSync(path).size).toBe(before.size);
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected(3000, 'api'));
    writeFileSync(path, '{');
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(fallback());
    writeFileSync(path, JSON.stringify({ scripts: { dev: 'portless web vite' } }));
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
    unlinkSync(path);
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(fallback());
    writeFileSync(path, JSON.stringify({ scripts: { dev: 'portless web vite' } }));
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
  });

  it('keys root, server cwd, reported folder and the actual port substituted into scripts', () => {
    const root = project({ dev: 'portless web vite' }, {
      'apps/api/package.json': JSON.stringify({ scripts: { dev: 'portless api vite' } }),
    });
    const outside = project({ dev: 'portless outside vite' });
    const resolver = createPreviewResolver();
    const saved = savedSetup(server('npm run dev'));
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
    expect(resolver.resolve(outside, saved, 3000, {})).toEqual(detected(3000, 'outside'));
    expect(resolver.resolve(root, saved, 3000, {}, outside)).toEqual(fallback());
    expect(resolver.resolve(root, saved, 3000, {}, root)).toEqual(detected());
    saved.definition.servers[0]!.cwd = 'apps/api';
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected(3000, 'api'));
    expect(resolver.resolve(root, saved, 3000, {}, root)).toEqual(fallback());
    expect(resolver.resolve(root, saved, 4000, {}, join(root, 'apps/api'))).toEqual(fallback(4000));
    saved.definition.servers[0]!.start = 'portless web-{{port}} vite';
    saved.definition.servers[0]!.port = 4000;
    expect(resolver.resolve(root, saved, 4000, {}, join(root, 'apps/api'))).toEqual(detected(4000, 'web-4000'));
    saved.definition.servers[0]!.port = 5000;
    expect(resolver.resolve(root, saved, 5000, {}, join(root, 'apps/api'))).toEqual(detected(5000, 'web-5000'));
  });

  it('recaptures config presence and package fields at every ancestor', () => {
    const root = project({}, { 'apps/web/package.json': '{}' });
    const resolver = createPreviewResolver();
    const saved = savedSetup({ cwd: 'apps/web', start: 'portless web vite' });
    for (const folder of [root, join(root, 'apps'), join(root, 'apps/web')]) {
      for (const config of ['portless.json', '.config/portless.json']) {
        expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
        const path = join(folder, config);
        mkdirSync(join(path, '..'), { recursive: true });
        writeFileSync(path, '{}');
        expect(resolver.resolve(root, saved, 3000, {})).toEqual(fallback());
        unlinkSync(path);
        expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
      }
      const path = join(folder, 'package.json');
      writeFileSync(path, JSON.stringify({ portless: {} }));
      expect(resolver.resolve(root, saved, 3000, {})).toEqual(fallback());
      writeFileSync(path, '{}');
      expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
    }
  });

  it('recaptures internal folder symlinks, physical ancestry and containment escapes', () => {
    const root = project({}, { 'first/package.json': '{}', 'second/package.json': '{}' });
    const outside = project();
    const link = join(root, 'web');
    symlinkSync(join(root, 'first'), link);
    const resolver = createPreviewResolver();
    const saved = savedSetup({ cwd: 'web', start: 'portless web vite' });
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
    unlinkSync(link);
    symlinkSync(join(root, 'second'), link);
    writeFileSync(join(root, 'second/portless.json'), '{}');
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(fallback());
    unlinkSync(join(root, 'second/portless.json'));
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
    unlinkSync(link);
    symlinkSync(outside, link);
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(fallback());
    unlinkSync(link);
    symlinkSync(join(root, 'first'), link);
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
  });

  it('recaptures package symlink targets and root symlink realpaths', () => {
    const root = project({}, {
      'first.json': JSON.stringify({ scripts: { dev: 'portless web vite' } }),
      'second.json': JSON.stringify({ scripts: { dev: 'portless api vite' } }),
    });
    const outside = project({ dev: 'portless outside vite' });
    const path = join(root, 'package.json');
    unlinkSync(path);
    symlinkSync(join(root, 'first.json'), path);
    const resolver = createPreviewResolver();
    const saved = savedSetup(server('npm run dev'));
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
    unlinkSync(path);
    symlinkSync(join(root, 'second.json'), path);
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected(3000, 'api'));
    unlinkSync(path);
    symlinkSync(join(outside, 'package.json'), path);
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(fallback());
    const holder = project();
    const rootLink = join(holder, 'project');
    symlinkSync(outside, rootLink);
    expect(resolver.resolve(rootLink, saved, 3000, {})).toEqual(detected(3000, 'outside'));
    unlinkSync(rootLink);
    symlinkSync(root, rootLink);
    expect(resolver.resolve(rootLink, saved, 3000, {})).toEqual(fallback());
  });

  it('does not remember an unreadable snapshot and recaptures it on the next call', () => {
    const root = project({ dev: 'portless web vite' });
    const resolver = createPreviewResolver();
    const saved = savedSetup(server('npm run dev'));
    const path = join(root, 'package.json');
    const temporary = join(root, 'package.saved');
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
    renameSync(path, temporary);
    symlinkSync(join(root, 'missing.json'), path);
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(fallback());
    unlinkSync(path);
    renameSync(temporary, path);
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
  });

  it('recovers from a transient read failure without any filesystem or input change', () => {
    const root = project({ dev: 'portless web vite' });
    const resolver = createPreviewResolver();
    const saved = savedSetup(server('npm run dev'));
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
    const reader = spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('Read unavailable'), { code: 'EIO' });
    });
    try {
      expect(resolver.resolve(root, saved, 3000, {})).toEqual(fallback());
      expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
    } finally {
      reader.mockRestore();
    }
  });

  it('isolates resolver instances, supports lifecycle invalidation and never shares mutable claims', () => {
    const root = project();
    const resolver = createPreviewResolver();
    const other = createPreviewResolver();
    const saved = savedSetup(server('portless web vite'));
    const claim = resolver.resolve(root, saved, 3000, {});
    if (claim.kind === 'detected') claim.url = 'https://changed.test/';
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
    resolver.forget(root);
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
    resolver.forget('/unrelated-project');
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
    resolver.clear();
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
    expect(other.resolve(root, saved, 3000, undefined)).toEqual(fallback());
    expect(resolver.resolve(root, saved, 3000, {})).toEqual(detected());
  });
});
