import * as fs from 'node:fs';
import { realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it, spyOn } from 'bun:test';
import { cleanupTempFixtures, makeDirWithFiles } from '@studio/fixtures';
import type { PreviewClaim, ProjectSetupDefinition, VersionedProjectSetup } from '@studio/events';
import { createPreviewResolver, previewDetectionCandidate, previewStateDirectory } from './preview-url.js';

afterAll(cleanupTempFixtures);

function project(scripts: Record<string, string> = {}, files: Record<string, string> = {}): string {
  return makeDirWithFiles({ files: { 'package.json': JSON.stringify({ scripts }), ...files } });
}

type SetupServer = Pick<ProjectSetupDefinition['servers'][number], 'cwd' | 'start' | 'previewUrl'>;
const server = (start: string): SetupServer => ({ cwd: '.', start });
const fallback = (port = 3000): PreviewClaim => ({ kind: 'port', port });
const manual = (url = 'https://web.test/'): PreviewClaim => ({ kind: 'manual', port: 3000, url });
const detected = (url = 'http://web.localhost:8080/'): PreviewClaim => ({ kind: 'detected', port: 3000, url });

function routeJson(folder: string, hostname = 'web.localhost'): string {
  return JSON.stringify([{ hostname, port: 3000, pid: process.pid, cwd: realpathSync(folder) }]);
}

function proxyEnv(folder: string, files: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { PORTLESS_STATE_DIR: makeDirWithFiles({ files: { 'proxy.port': '8080', 'proxy.pid': String(process.pid), 'routes.json': routeJson(folder), ...files } }) };
}

function savedSetup(server: SetupServer, prepare = ''): VersionedProjectSetup {
  return {
    revision: 'revision-1',
    definition: {
      prepare,
      install: { script: '', inputs: [], outputs: [] },
      servers: [{ id: 'web', port: 3000, ...server }],
    },
  };
}

describe('Project Preview URL detection', () => {
  it('detects positional and quoted names with known proxy settings and validates matching routes', () => {
    const root = project();
    const env = proxyEnv(root);
    const resolver = createPreviewResolver();
    for (const start of [
      'portless web vite dev', "portless 'web' vite dev", 'portless "web" vite dev', "portless 'we'b vite dev",
      'portless web --no-worktree vite dev', 'portless web --app-port {{port}} vite dev', 'portless web --app-port=3000 vite dev',
      'portless run --name web --no-worktree vite dev', 'portless run --no-worktree --name=web vite dev',
      'portless run --name web --prefix "" vite dev', 'portless run --name web --prefix= vite dev',
    ]) {
      const saved = savedSetup(server(start));
      expect(previewDetectionCandidate(saved.definition.servers[0]!), start).toBe(true);
      expect(resolver.resolve(root, saved, 3000, env, '.'), start).toEqual(detected());
    }
    const dotted = proxyEnv(root, { 'routes.json': routeJson(root, 'api.web.localhost') });
    expect(resolver.resolve(root, savedSetup(server('portless api.web vite')), 3000, dotted, '.')).toEqual(detected('http://api.web.localhost:8080/'));
  });

  it('derives HTTP, HTTPS, standard and custom ports, and custom domains from persisted state', () => {
    const root = project();
    const saved = savedSetup(server('portless web vite'));
    const resolver = createPreviewResolver();
    const cases: { files: Record<string, string>; url: string }[] = [
      { files: { 'proxy.port': '80' }, url: 'http://web.localhost/' },
      { files: { 'proxy.port': '443', 'proxy.tls': '1' }, url: 'https://web.localhost/' },
      { files: { 'proxy.port': '8443', 'proxy.tls': '1' }, url: 'https://web.localhost:8443/' },
      { files: { 'proxy.tld': 'example.test', 'routes.json': routeJson(root, 'web.example.test') }, url: 'http://web.example.test:8080/' },
      { files: { 'proxy.tlds': 'example.test\nlocalhost\n', 'proxy.tld': 'ignored.test', 'routes.json': routeJson(root, 'web.example.test') }, url: 'http://web.example.test:8080/' },
      { files: { 'proxy.tlds': '["example.test","localhost"]', 'routes.json': routeJson(root, 'web.example.test') }, url: 'http://web.example.test:8080/' },
    ];
    for (const { files, url } of cases) expect(resolver.resolve(root, saved, 3000, proxyEnv(root, files), '.')).toEqual(detected(url));
  });

  it('uses the captured home only when an explicit state directory was not selected', () => {
    const root = project();
    const explicit = proxyEnv(root);
    const home = makeDirWithFiles({ files: {
      '.portless/proxy.port': '443', '.portless/proxy.pid': String(process.pid), '.portless/proxy.tls': '1', '.portless/routes.json': routeJson(root),
    } });
    const resolver = createPreviewResolver();
    const saved = savedSetup(server('portless web vite'));
    expect(resolver.resolve(root, saved, 3000, { HOME: home }, root)).toEqual(detected('https://web.localhost/'));
    expect(resolver.resolve(root, saved, 3000, { HOME: home, ...explicit }, root)).toEqual(detected());
    expect(resolver.resolve(root, saved, 3000, { HOME: home, PORTLESS_STATE_DIR: '/does-not-exist' }, root)).toEqual(fallback());
    expect(resolver.resolve(root, saved, 3000, { HOME: home, PORTLESS_STATE_DIR: 'relative' }, root)).toEqual(fallback());
    expect(resolver.resolve(root, saved, 3000, { HOME: home, SUDO_USER: 'example' }, root)).toEqual(fallback());
  });

  it('shares the absolute state directory selection without requiring files to exist', () => {
    const home = makeDirWithFiles({});
    const state = makeDirWithFiles({});
    expect(previewStateDirectory(undefined)).toBeUndefined();
    expect(previewStateDirectory({})).toBeUndefined();
    expect(previewStateDirectory({ HOME: home })).toBe(join(home, '.portless'));
    expect(previewStateDirectory({ HOME: home, PORTLESS_STATE_DIR: join(state, '.') })).toBe(state);
    expect(previewStateDirectory({ HOME: home, PORTLESS_STATE_DIR: '' })).toBe(join(home, '.portless'));
    expect(previewStateDirectory({ HOME: home, PORTLESS_STATE_DIR: 'relative' })).toBeUndefined();
    expect(previewStateDirectory({ HOME: 'relative' })).toBeUndefined();
    expect(previewStateDirectory({ HOME: home, SUDO_USER: 'example' })).toBeUndefined();
    expect(previewStateDirectory({ HOME: home, SUDO_USER: 'example', PORTLESS_STATE_DIR: state })).toBe(state);
  });

  it('retains the known named URL when stopping removes the app route', () => {
    const root = project();
    const env = proxyEnv(root);
    const path = join(env.PORTLESS_STATE_DIR!, 'routes.json');
    const resolver = createPreviewResolver();
    const saved = savedSetup(server('portless web vite'));
    expect(resolver.resolve(root, saved, 3000, env, root)).toEqual(detected());
    writeFileSync(path, '[]');
    expect(resolver.resolve(root, saved, 3000, env, root)).toEqual(detected());
    unlinkSync(path);
    expect(resolver.resolve(root, saved, 3000, env, root)).toEqual(detected());
    writeFileSync(path, routeJson(root, 'other.localhost'));
    expect(resolver.resolve(root, saved, 3000, env, root)).toEqual(detected());
    writeFileSync(path, routeJson(root));
    expect(resolver.resolve(root, saved, 3000, env, root)).toEqual(detected());
    unlinkSync(join(env.PORTLESS_STATE_DIR!, 'proxy.port'));
    expect(resolver.resolve(root, saved, 3000, env, root)).toEqual(fallback());
  });

  it('declines incomplete, malformed or ambiguous proxy settings and routes', () => {
    const root = project();
    const resolver = createPreviewResolver();
    const saved = savedSetup(server('portless web vite'));
    const route = { hostname: 'web.localhost', port: 3000, pid: process.pid, cwd: realpathSync(root) };
    const configurations: Record<string, string>[] = [
      { 'proxy.port': '' }, { 'proxy.port': '0' }, { 'proxy.port': '65536' }, { 'proxy.port': '8080unknown' },
      { 'proxy.pid': '0' }, { 'proxy.pid': '-1' }, { 'proxy.pid': 'unknown' },
      { 'proxy.tlds': '[' }, { 'proxy.tlds': '[]' }, { 'proxy.tlds': '["bad..test"]' }, { 'proxy.tld': '' },
      { 'routes.json': '{' }, { 'routes.json': '{}' },
      { 'routes.json': JSON.stringify([{ ...route, port: 4000 }]) },
      { 'routes.json': JSON.stringify([{ ...route, cwd: '/does-not-exist' }]) },
      { 'routes.json': JSON.stringify([{ ...route, cwd: '.' }]) },
      { 'routes.json': JSON.stringify([{ ...route, pid: 0 }]) },
      { 'routes.json': JSON.stringify([{ ...route, retired: true }]) },
      { 'routes.json': JSON.stringify([{ ...route, upstream: { host: 'remote.test' } }]) },
      { 'routes.json': JSON.stringify([route, route]) },
      { 'routes.json': ' '.repeat(1048577) },
    ];
    for (const files of configurations) expect(resolver.resolve(root, saved, 3000, proxyEnv(root, files), root)).toEqual(fallback());
    for (const file of ['proxy.port', 'proxy.pid']) {
      const env = proxyEnv(root);
      unlinkSync(join(env.PORTLESS_STATE_DIR!, file));
      expect(resolver.resolve(root, saved, 3000, env, root)).toEqual(fallback());
    }
    const outside = project();
    expect(resolver.resolve(root, saved, 3000, proxyEnv(outside), root)).toEqual(fallback());
  });

  it('recaptures changed commands, project configuration, proxy state and route records without a cache', () => {
    const root = project();
    const env = proxyEnv(root);
    const state = env.PORTLESS_STATE_DIR!;
    const resolver = createPreviewResolver();
    const saved = savedSetup(server('portless web vite'));
    expect(resolver.resolve(root, saved, 3000, env, root)).toEqual(detected());
    writeFileSync(join(state, 'proxy.port'), '9090');
    expect(resolver.resolve(root, saved, 3000, env, root)).toEqual(detected('http://web.localhost:9090/'));
    writeFileSync(join(state, 'proxy.tls'), '1');
    expect(resolver.resolve(root, saved, 3000, env, root)).toEqual(detected('https://web.localhost:9090/'));
    writeFileSync(join(state, 'proxy.tlds'), 'example.test\n');
    expect(resolver.resolve(root, saved, 3000, env, root)).toEqual(detected('https://web.example.test:9090/'));
    saved.definition.servers[0]!.start = 'portless api vite';
    writeFileSync(join(state, 'routes.json'), routeJson(root, 'api.example.test'));
    expect(resolver.resolve(root, saved, 3000, env, root)).toEqual(detected('https://api.example.test:9090/'));
    writeFileSync(join(root, 'portless.json'), '{}');
    expect(resolver.resolve(root, saved, 3000, env, root)).toEqual(fallback());
    unlinkSync(join(root, 'portless.json'));
    expect(resolver.resolve(root, saved, 3000, env, root)).toEqual(detected('https://api.example.test:9090/'));
    unlinkSync(join(state, 'proxy.tls'));
    expect(resolver.resolve(root, saved, 3000, env, root)).toEqual(detected('http://api.example.test:9090/'));
  });

  it('does not remember transient state reads or liveness failures', () => {
    const root = project();
    const env = proxyEnv(root);
    const resolver = createPreviewResolver();
    const saved = savedSetup(server('portless web vite'));
    const reader = spyOn(fs, 'readFileSync').mockImplementationOnce(() => { throw Object.assign(new Error('Read unavailable'), { code: 'EIO' }); });
    try {
      expect(resolver.resolve(root, saved, 3000, env, root)).toEqual(fallback());
      expect(resolver.resolve(root, saved, 3000, env, root)).toEqual(detected());
    } finally {
      reader.mockRestore();
    }
    const liveness = spyOn(process, 'kill').mockImplementationOnce(() => { throw Object.assign(new Error('Process unavailable'), { code: 'ESRCH' }); });
    try {
      expect(resolver.resolve(root, saved, 3000, env, root)).toEqual(fallback());
      expect(resolver.resolve(root, saved, 3000, env, root)).toEqual(detected());
    } finally {
      liveness.mockRestore();
    }
  });

  it('does not infer the active proxy scheme, port or domain from a named command', () => {
    const root = project();
    const resolver = createPreviewResolver();
    for (const start of [
      'portless web vite dev', "portless 'web' vite dev", 'portless "web" vite dev',
      'portless api.web pnpm start', 'portless web --no-worktree vite dev',
      'portless web --app-port {{port}} vite dev', 'portless web --app-port=3000 vite dev',
      'portless run --name web --no-worktree vite dev', 'portless run --no-worktree --name=web vite dev',
      'portless run --name web --prefix "" vite dev', 'portless run --name web --prefix= vite dev',
    ]) expect(resolver.resolve(root, savedSetup(server(start)), 3000, {}, '.')).toEqual(fallback());
  });

  it('declines project configuration rather than guessing the running daemon configuration', () => {
    const configurations: Record<string, string>[] = [
      { 'portless.json': '{}' }, { '.config/portless.json': '{"name":"custom"}' },
      { 'package.json': JSON.stringify({ portless: { proxy: false } }) },
      { 'package.json': '{' }, { 'package.json': 'null' }, { 'package.json': '[]' },
      { 'package.json': ' '.repeat(1048577) },
      { 'portless.json': '{}', 'apps/web/package.json': '{}' },
    ];
    const resolver = createPreviewResolver();
    for (const files of configurations) {
      const root = project({}, files);
      expect(resolver.resolve(root, savedSetup(server('portless web vite')), 3000, proxyEnv(root), '.')).toEqual(fallback());
    }
  });

  it('does not treat requested environment settings or a parent URL as daemon evidence', () => {
    const root = project();
    const resolver = createPreviewResolver();
    const saved = savedSetup(server('portless web vite'));
    for (const env of [
      undefined, {}, { PORTLESS: '0' }, { PORTLESS_TLD: 'example.test' }, { PORTLESS_HTTPS: '' },
      { PORTLESS_PORT: undefined }, { PORTLESS_URL: 'https://parent.test/' },
      { PORTLESS_HTTPS: '0', PORTLESS_PORT: '8080', PORTLESS_TLD: 'example.test' },
      { PORTLESS_HTTPS: '1', PORTLESS_PORT: '443', PORTLESS_TLD: 'localhost' },
      { PORTLESS_STATE_DIR: '/does-not-exist' },
    ]) expect(resolver.resolve(root, saved, 3000, env, '.')).toEqual(fallback());
  });

  it('does not execute preparation, infer names or interpret shell expressions', () => {
    const root = project();
    const resolver = createPreviewResolver();
    const env = proxyEnv(root);
    for (const start of [
      'npx portless web vite',
      'portless', 'portless web', 'portless run vite dev', 'portless run --name web vite dev',
      'PORTLESS_HTTPS=0 portless web vite', 'env PORTLESS_PORT=8080 portless web vite',
      'portless web vite && echo ok', 'portless web vite | cat', 'portless web vite &',
      'portless web vite; echo ok', 'portless web vite > output', 'portless $NAME vite',
      'portless `hostname` vite', 'portless web vite\necho ok', 'portless web vite # comment',
      'portless web --https=false vite', 'portless --tld test web vite', 'portless web vite PORTLESS_TLD=test', 'portless web --app-port=4000 vite',
      'portless web..api vite', 'portless WEB vite', 'portless web_test vite', 'portless "web vite',
      'portless proxy start', 'portless alias web http://localhost:3000',
    ]) expect(resolver.resolve(root, savedSetup(server(start)), 3000, env, '.'), start).toEqual(fallback());
    for (const prepare of ['source .env', 'export PORTLESS_HTTPS=0', 'prepare-environment']) {
      expect(resolver.resolve(root, savedSetup(server('portless web vite'), prepare), 3000, env, '.')).toEqual(fallback());
    }
    expect(resolver.resolve(root, savedSetup(server('portless web vite'), 'export PATH=\'/tools/bin\':"$PATH"'), 3000, env, '.')).toEqual(detected());
  });

  it('returns plain port claims without reading files or inspecting the environment', () => {
    const root = project({ dev: 'portless web vite', start: 'portless web vite' });
    const resolver = createPreviewResolver();
    const accessed: string[] = [];
    const env = new Proxy({}, { ownKeys() { accessed.push('keys'); throw new Error('Environment enumeration'); }, get() { accessed.push('value'); throw new Error('Environment read'); } });
    const reader = spyOn(fs, 'readFileSync').mockImplementation(() => { throw new Error('Unexpected file read'); });
    const realpath = spyOn(fs as { realpathSync(path: fs.PathLike): string }, 'realpathSync').mockImplementation(() => { throw new Error('Unexpected path read'); });
    const stat = spyOn(fs, 'statSync').mockImplementation(() => { throw new Error('Unexpected stat'); });
    const watch = spyOn(fs, 'watch').mockImplementation(() => { throw new Error('Unexpected watch'); });
    const watchFile = spyOn(fs, 'watchFile').mockImplementation(() => { throw new Error('Unexpected file watch'); });
    const liveness = spyOn(process, 'kill').mockImplementation(() => { throw new Error('Unexpected liveness check'); });
    try {
      for (const start of [
        'vite dev', 'node server.js', 'python server.py',
        'npm run dev', 'npm run start', 'npm start', 'pnpm run dev', 'pnpm run start', 'pnpm dev', 'pnpm start',
        'yarn run dev', 'yarn run start', 'yarn dev', 'yarn start', 'bun run dev', 'bun run start', 'bun dev', 'bun start',
        'npm exec portless web vite', 'pnpm exec portless web vite', 'yarn portless web vite', 'bun x portless web vite',
        'portless', 'portless web', 'portless run vite dev', 'portless proxy start',
      ]) {
        const saved = savedSetup(server(start));
        expect(previewDetectionCandidate(saved.definition.servers[0]!), start).toBe(false);
        expect(resolver.resolve(root, saved, 3000, env, '.'), start).toEqual(fallback());
        expect(reader, start).toHaveBeenCalledTimes(0);
        expect(realpath, start).toHaveBeenCalledTimes(0);
        expect(stat, start).toHaveBeenCalledTimes(0);
        expect(watch, start).toHaveBeenCalledTimes(0);
        expect(watchFile, start).toHaveBeenCalledTimes(0);
        expect(liveness, start).toHaveBeenCalledTimes(0);
      }
      expect(resolver.resolve('/does-not-exist', null, 3000, env, '.')).toEqual(fallback());
      expect(reader).toHaveBeenCalledTimes(0);
      expect(realpath).toHaveBeenCalledTimes(0);
      expect(stat).toHaveBeenCalledTimes(0);
      expect(watch).toHaveBeenCalledTimes(0);
      expect(watchFile).toHaveBeenCalledTimes(0);
      expect(liveness).toHaveBeenCalledTimes(0);
      expect(accessed).toEqual([]);
    } finally {
      reader.mockRestore();
      realpath.mockRestore();
      stat.mockRestore();
      watch.mockRestore();
      watchFile.mockRestore();
      liveness.mockRestore();
    }
  });
});

describe('Project Preview URL identity and manual claims', () => {
  it('normalizes an explicit URL independently of commands, preparation and environment', () => {
    const root = project({}, { 'package.json': '{', 'portless.json': '{' });
    const resolver = createPreviewResolver();
    const saved = savedSetup({ ...server('PORTLESS=0 unknown'), previewUrl: 'HTTPS://WEB.TEST:443/preview?q=1#card' }, 'source .env');
    expect(resolver.resolve(root, saved, 3000, undefined, '.')).toEqual(manual('https://web.test/preview?q=1#card'));
    saved.definition.servers[0]!.previewUrl = 'invalid';
    expect(resolver.resolve(root, saved, 3000, {}, '.')).toEqual(fallback());
  });

  it('requires the same canonical reported folder and port for manual and detected candidates', () => {
    const root = project({}, { 'apps/web/package.json': '{}', 'apps/api/package.json': '{}' });
    const resolver = createPreviewResolver();
    for (const previewUrl of [undefined, 'https://web.test/']) {
      const saved = savedSetup({ cwd: 'apps/web', start: 'portless web vite', previewUrl });
      const matched = previewUrl === undefined ? detected() : manual();
      const env = proxyEnv(join(root, 'apps/web'));
      expect(resolver.resolve(root, saved, 3000, env, 'apps/web')).toEqual(matched);
      expect(resolver.resolve(root, saved, 3000, env, './apps//web/.')).toEqual(matched);
      expect(resolver.resolve(root, saved, 3000, env, 'apps/api')).toEqual(fallback());
      expect(resolver.resolve(root, saved, 3000, env, '.')).toEqual(fallback());
      expect(resolver.resolve(root, saved, 3000, env)).toEqual(fallback());
      expect(resolver.resolve(root, saved, 4000, env, 'apps/web')).toEqual(fallback(4000));
      expect(resolver.resolve(root, saved, 3000, env, join(root, 'apps/web'))).toEqual(matched);
    }
  });

  it('uses root for an omitted folder, never an arbitrary server with the same port', () => {
    const root = project();
    const resolver = createPreviewResolver();
    expect(resolver.resolve(root, savedSetup({ ...server('unknown'), previewUrl: 'https://web.test/' }), 3000, {})).toEqual(manual());
  });

  it('does not read package or proxy configuration to honor an explicit URL', () => {
    const root = project();
    const resolver = createPreviewResolver();
    const saved = savedSetup({ ...server('portless web vite'), previewUrl: 'http://web.test:8080/route' });
    const reader = spyOn(fs, 'readFileSync').mockImplementation(() => { throw new Error('Unexpected file read'); });
    try {
      expect(previewDetectionCandidate(saved.definition.servers[0]!)).toBe(false);
      expect(resolver.resolve(root, saved, 3000, undefined, '.')).toEqual(manual('http://web.test:8080/route'));
      expect(reader).toHaveBeenCalledTimes(0);
    } finally {
      reader.mockRestore();
    }
  });

  it('recognizes contained folder aliases and root aliases without crossing project boundaries', () => {
    const root = project({}, { 'apps/web/package.json': '{}' });
    const holder = project();
    const alias = join(holder, 'project');
    symlinkSync(root, alias);
    symlinkSync(join(root, 'apps/web'), join(root, 'web'));
    const resolver = createPreviewResolver();
    const saved = savedSetup({ cwd: 'web', start: 'unknown', previewUrl: 'https://web.test/' });
    expect(resolver.resolve(root, saved, 3000, {}, 'apps/web')).toEqual(manual());
    expect(resolver.resolve(alias, saved, 3000, {}, 'apps/web')).toEqual(manual());
    const outside = project();
    symlinkSync(outside, join(root, 'outside'));
    for (const cwd of ['../outside', outside, 'outside']) {
      expect(resolver.resolve(root, savedSetup({ cwd, start: 'unknown', previewUrl: 'https://web.test/' }), 3000, {}, cwd)).toEqual(fallback());
    }
  });

  it('declines missing or non-directory folders, including manual overrides', () => {
    const root = project();
    const resolver = createPreviewResolver();
    for (const cwd of ['missing', 'package.json']) {
      const saved = savedSetup({ cwd, start: 'unknown', previewUrl: 'https://web.test/' });
      expect(resolver.resolve(root, saved, 3000, {}, cwd)).toEqual(fallback());
    }
    const saved = savedSetup({ ...server('unknown'), previewUrl: 'https://web.test/' });
    expect(resolver.resolve('/does-not-exist', saved, 3000, {}, '.')).toEqual(fallback());
  });

  it('reflects setup changes immediately and does not share mutable claims', () => {
    const root = project();
    const resolver = createPreviewResolver();
    const saved = savedSetup({ ...server('unknown'), previewUrl: 'https://web.test/' });
    const claim = resolver.resolve(root, saved, 3000, {}, '.');
    if (claim.kind === 'manual') claim.url = 'https://changed.test/';
    expect(resolver.resolve(root, saved, 3000, {}, '.')).toEqual(manual());
    saved.definition.servers[0]!.previewUrl = 'http://web.test:8080/route';
    expect(resolver.resolve(root, saved, 3000, {}, '.')).toEqual(manual('http://web.test:8080/route'));
    delete saved.definition.servers[0]!.previewUrl;
    expect(resolver.resolve(root, saved, 3000, {}, '.')).toEqual(fallback());
    expect(resolver.resolve(root, null, 3000, {}, '.')).toEqual(fallback());
  });

  it('recaptures folder symlink targets instead of retaining a previous match', () => {
    const root = project({}, { 'first/package.json': '{}', 'second/package.json': '{}' });
    const link = join(root, 'web');
    symlinkSync(join(root, 'first'), link);
    const resolver = createPreviewResolver();
    const saved = savedSetup({ cwd: 'web', start: 'unknown', previewUrl: 'https://web.test/' });
    expect(resolver.resolve(root, saved, 3000, {}, 'first')).toEqual(manual());
    unlinkSync(link);
    symlinkSync(join(root, 'second'), link);
    expect(resolver.resolve(root, saved, 3000, {}, 'first')).toEqual(fallback());
    expect(resolver.resolve(root, saved, 3000, {}, 'second')).toEqual(manual());
  });

  it('recovers from transient filesystem failure and folder disappearance without invalidation', () => {
    const root = project({}, { 'web/package.json': '{}' });
    const resolver = createPreviewResolver();
    const saved = savedSetup({ cwd: 'web', start: 'unknown', previewUrl: 'https://web.test/' });
    expect(resolver.resolve(root, saved, 3000, {}, 'web')).toEqual(manual());
    const realpath = spyOn(fs as { realpathSync(path: fs.PathLike): string }, 'realpathSync').mockImplementationOnce(() => { throw Object.assign(new Error('Read unavailable'), { code: 'EIO' }); });
    try {
      expect(resolver.resolve(root, saved, 3000, {}, 'web')).toEqual(fallback());
      expect(resolver.resolve(root, saved, 3000, {}, 'web')).toEqual(manual());
    } finally {
      realpath.mockRestore();
    }
    renameSync(join(root, 'web'), join(root, 'saved'));
    expect(resolver.resolve(root, saved, 3000, {}, 'web')).toEqual(fallback());
    renameSync(join(root, 'saved'), join(root, 'web'));
    writeFileSync(join(root, 'web/package.json'), '{');
    expect(resolver.resolve(root, saved, 3000, {}, 'web')).toEqual(manual());
  });
});
