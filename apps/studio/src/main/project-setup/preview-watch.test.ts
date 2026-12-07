import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'bun:test';
import type { VersionedProjectSetup } from '@studio/events';
import { cleanupTempFixtures, makeDirWithFiles } from '@studio/fixtures';
import { canonicalPath } from '../lib/canonical-path.js';
import { createPreviewResolver } from './preview-url.js';
import { previewWatchPlan, watchPreviewPlan } from './preview-watch.js';

afterAll(cleanupTempFixtures);

type WatcherFactory = NonNullable<Parameters<typeof watchPreviewPlan>[3]>;
type Listener = Parameters<WatcherFactory>[2];

class FakeWatcher {
  closes = 0;
  unrefs = 0;
  errors: ((error: Error) => void)[] = [];
  closeAction?: () => void;
  unrefAction?: () => void;
  onAction?: () => void;

  constructor(readonly directory: string, readonly listener: Listener) {}

  on(_event: 'error', listener: (error: Error) => void): this {
    this.errors.push(listener);
    this.onAction?.();
    return this;
  }

  unref(): this {
    this.unrefs++;
    this.unrefAction?.();
    return this;
  }

  close(): void {
    this.closes++;
    this.closeAction?.();
  }

  error(): void {
    for (const listener of this.errors) listener(new Error('watch unavailable'));
  }

  emit(filename: string | Buffer | null, event: 'change' | 'rename' = 'change'): void {
    this.listener(event, filename);
  }
}

function fakeWatchers(install?: (handle: FakeWatcher, index: number) => void) {
  const handles: FakeWatcher[] = [];
  const factory: WatcherFactory = (directory, options, listener) => {
    expect(options).toEqual({ recursive: false });
    const handle = new FakeWatcher(directory, listener);
    install?.(handle, handles.length);
    handles.push(handle);
    return handle;
  };
  return { handles, factory };
}

function nativePlan() {
  return { key: 'fixture', inputs: new Map([
    ['/project', new Set(['package.json', 'portless.json', '.config'])],
    ['/state', new Set(['proxy.port', 'routes.json'])],
  ]) };
}

function fixture(files: Record<string, string> = {}): string {
  return canonicalPath(makeDirWithFiles({ files }));
}

describe('finite preview watch plans', () => {
  it('covers only resolver ancestry, deduplicates directories and keeps keys deterministic', () => {
    const root = fixture({ 'apps/web/package.json': '{}', 'other/package.json': '{}' });
    const plan = previewWatchPlan(root, [{ cwd: 'apps/web' }, { cwd: 'apps' }]);
    for (const directory of [root, join(root, 'apps'), join(root, 'apps/web')]) {
      expect([...plan.inputs.get(directory)!].sort()).toEqual(['.config', 'package.json', 'portless.json', ...(directory === root ? ['apps'] : directory === join(root, 'apps') ? ['web'] : [])].sort());
    }
    expect(plan.inputs.get(dirname(root))?.has(basename(root))).toBe(true);
    expect(plan.inputs.has(join(root, 'other'))).toBe(false);
    expect(plan.key).toBe(previewWatchPlan(root, [{ cwd: 'apps' }, { cwd: 'apps/web' }, { cwd: 'apps/web' }]).key);
  });

  it('observes .config creation, removal and replacement through its parent entry', () => {
    const root = fixture({ 'package.json': '{}' });
    const absent = previewWatchPlan(root, [{ cwd: '.' }]);
    expect(absent.inputs.get(root)?.has('.config')).toBe(true);
    mkdirSync(join(root, '.config'));
    const present = previewWatchPlan(root, [{ cwd: '.' }]);
    expect(present.inputs.get(root)?.has('.config')).toBe(true);
    expect([...present.inputs.get(join(root, '.config'))!]).toEqual(['portless.json']);
    expect(present.key).not.toBe(absent.key);
    renameSync(join(root, '.config'), join(root, 'old-config'));
    mkdirSync(join(root, '.config'));
    expect(previewWatchPlan(root, [{ cwd: '.' }]).key).not.toBe(present.key);
    rmSync(join(root, '.config'), { recursive: true });
    expect(previewWatchPlan(root, [{ cwd: '.' }]).key).toBe(absent.key);
  });

  it('observes the nearest existing state ancestor and rearms on creation and recreation', () => {
    const root = fixture({ 'project/package.json': '{}' });
    const project = join(root, 'project');
    const state = join(root, 'missing', 'proxy');
    const absent = previewWatchPlan(project, [{ cwd: '.' }], state);
    expect(absent.inputs.get(root)?.has('missing')).toBe(true);
    expect(absent.inputs.has(state)).toBe(false);
    mkdirSync(dirname(state));
    const parentPresent = previewWatchPlan(project, [{ cwd: '.' }], state);
    expect(parentPresent.inputs.get(dirname(state))?.has('proxy')).toBe(true);
    expect(parentPresent.key).not.toBe(absent.key);
    mkdirSync(state);
    const present = previewWatchPlan(project, [{ cwd: '.' }], state);
    expect([...present.inputs.get(state)!].sort()).toEqual(['proxy.pid', 'proxy.port', 'proxy.tld', 'proxy.tlds', 'proxy.tls', 'routes.json']);
    expect(present.inputs.get(dirname(state))?.has('proxy')).toBe(true);
    expect(present.key).not.toBe(parentPresent.key);
    renameSync(state, join(root, 'old-proxy'));
    mkdirSync(state);
    const recreated = previewWatchPlan(project, [{ cwd: '.' }], state);
    expect([...recreated.inputs]).toEqual([...present.inputs]);
    expect(recreated.key).not.toBe(present.key);
    rmSync(state, { recursive: true });
    expect(previewWatchPlan(project, [{ cwd: '.' }], state).key).toBe(parentPresent.key);
  });

  it('does not watch proxy state unless a directory was supplied', () => {
    const root = fixture({ 'package.json': '{}' });
    const plan = previewWatchPlan(root, [{ cwd: '.' }]);
    expect([...plan.inputs.values()].some((names) => names.has('proxy.pid'))).toBe(false);
  });

  it('rejects lexical escapes and canonical servers outside the project', () => {
    const root = fixture({ 'project/package.json': '{}', 'outside/package.json': '{}' });
    const project = join(root, 'project');
    symlinkSync(join(root, 'outside'), join(project, 'escape'));
    expect(previewWatchPlan(project, [{ cwd: 'escape' }, { cwd: '../outside' }, { cwd: join(root, 'outside') }]).inputs.size).toBe(0);
  });

  it('includes canonical target parents and lexical names for symlinked input files and directories', () => {
    const root = fixture({ 'project/package-source.json': '{}', 'config-source/portless.json': '{}', 'state-source/proxy.pid': '1', 'proxy-source/port': '8080' });
    const project = join(root, 'project');
    symlinkSync(join(project, 'package-source.json'), join(project, 'package.json'));
    symlinkSync(join(root, 'config-source'), join(project, '.config'));
    symlinkSync(join(root, 'proxy-source/port'), join(root, 'state-source/proxy.port'));
    symlinkSync(join(root, 'state-source'), join(root, 'state'));
    const plan = previewWatchPlan(project, [{ cwd: '.' }], join(root, 'state'));
    expect(plan.inputs.get(project)?.has('package.json')).toBe(true);
    expect(plan.inputs.get(project)?.has('package-source.json')).toBe(true);
    expect(plan.inputs.get(project)?.has('.config')).toBe(true);
    expect(plan.inputs.get(join(root, 'config-source'))?.has('portless.json')).toBe(true);
    expect(plan.inputs.get(root)?.has('config-source')).toBe(true);
    expect(plan.inputs.get(root)?.has('state')).toBe(true);
    expect(plan.inputs.get(root)?.has('state-source')).toBe(true);
    expect(plan.inputs.get(join(root, 'proxy-source'))?.has('port')).toBe(true);
  });

  it('rearms when a watched canonical server directory is replaced at the same path', () => {
    const root = fixture({ 'web/package.json': '{}' });
    const before = previewWatchPlan(root, [{ cwd: 'web' }]);
    renameSync(join(root, 'web'), join(root, 'old-web'));
    mkdirSync(join(root, 'web'));
    expect(previewWatchPlan(root, [{ cwd: 'web' }]).key).not.toBe(before.key);
    expect(before.inputs.get(root)?.has('web')).toBe(true);
  });

  it('keeps the lexical project alias parent so replacing the alias can rebuild the plan', () => {
    const root = fixture({ 'first/package.json': '{}', 'second/package.json': '{}' });
    const alias = join(root, 'project');
    symlinkSync(join(root, 'first'), alias);
    const before = previewWatchPlan(alias, [{ cwd: '.' }]);
    expect(before.inputs.get(root)?.has('project')).toBe(true);
    expect(before.inputs.get(join(root, 'first'))?.has('package.json')).toBe(true);
    rmSync(alias);
    symlinkSync(join(root, 'second'), alias);
    const after = previewWatchPlan(alias, [{ cwd: '.' }]);
    expect(after.key).not.toBe(before.key);
    expect(after.inputs.get(join(root, 'second'))?.has('package.json')).toBe(true);
    expect(after.inputs.has(join(root, 'first'))).toBe(false);
  });

  it('observes canonical parent configuration through an in-project server symlink', () => {
    const root = fixture({
      'canonical/web/package.json': JSON.stringify({ scripts: { dev: 'portless web vite' } }),
      'state/proxy.pid': String(process.pid), 'state/proxy.port': '8080',
    });
    symlinkSync(join(root, 'canonical/web'), join(root, 'alias'));
    const saved: VersionedProjectSetup = { revision: 'fixture', definition: {
      prepare: '', install: { script: '', inputs: [], outputs: [] },
      servers: [{ id: 'web', cwd: 'alias', start: 'npm run dev', port: 3000 }],
    } };
    const resolver = createPreviewResolver();
    const resolvePreview = () => resolver.resolve(root, saved, 3000, { PORTLESS_STATE_DIR: join(root, 'state') }, 'alias');
    expect(resolvePreview().kind).toBe('detected');
    const plan = previewWatchPlan(root, saved.definition.servers, join(root, 'state'));
    expect(plan.inputs.get(root)?.has('alias')).toBe(true);
    expect(plan.inputs.get(join(root, 'canonical'))?.has('portless.json')).toBe(true);
    const native = fakeWatchers();
    const claims: string[] = [];
    const close = watchPreviewPlan(plan, () => claims.push(resolvePreview().kind), () => { throw new Error('unexpected failure'); }, native.factory);
    writeFileSync(join(root, 'canonical/portless.json'), '{}');
    native.handles.find((handle) => handle.directory === join(root, 'canonical'))!.emit('portless.json');
    expect(claims).toEqual(['port']);
    close();
  });
});

describe('native preview watch ownership', () => {
  it('can close an empty plan without installing handles or reporting unavailability', () => {
    const native = fakeWatchers();
    let unavailable = 0;
    const close = watchPreviewPlan({ key: 'empty', inputs: new Map() }, () => { throw new Error('unexpected change'); }, () => unavailable++, native.factory);
    close();
    close();
    expect(native.handles).toEqual([]);
    expect(unavailable).toBe(0);
  });

  it('reports failure once when the first watcher cannot be installed', () => {
    let unavailable = 0;
    const close = watchPreviewPlan(nativePlan(), () => { throw new Error('unexpected change'); }, () => unavailable++, () => { throw new Error('watch failed'); });
    close();
    close();
    expect(unavailable).toBe(1);
  });

  it('filters filenames per directory, accepts buffers and unknown names, and never debounces', () => {
    const native = fakeWatchers();
    let changes = 0;
    const close = watchPreviewPlan(nativePlan(), () => changes++, () => { throw new Error('unexpected failure'); }, native.factory);
    const [project, state] = native.handles;
    expect(native.handles.map((handle) => handle.unrefs)).toEqual([1, 1]);
    for (const name of ['unrelated.ts', 'routes.json', 'nested/package.json', '', 'package.json.bak']) project!.emit(name);
    state!.emit('package.json');
    expect(changes).toBe(0);
    project!.emit('package.json');
    project!.emit(Buffer.from('portless.json'), 'rename');
    project!.emit('.config', 'rename');
    state!.emit('proxy.port');
    state!.emit('routes.json', 'rename');
    state!.emit(null);
    expect(changes).toBe(6);
    close();
  });

  it('closes every handle on the first post-install error and ignores later callbacks', () => {
    const native = fakeWatchers();
    let changes = 0;
    let unavailable = 0;
    const close = watchPreviewPlan(nativePlan(), () => changes++, () => unavailable++, native.factory);
    native.handles[0]!.error();
    for (const handle of native.handles) {
      handle.emit(null);
      handle.error();
    }
    close();
    expect(changes).toBe(0);
    expect(unavailable).toBe(1);
    expect(native.handles.map((handle) => handle.closes)).toEqual([1, 1]);
  });

  it('cleans up a partial installation if a later factory call throws', () => {
    const native = fakeWatchers((_handle, index) => {
      if (index === 1) throw new Error('installation failed');
    });
    let unavailable = 0;
    const close = watchPreviewPlan(nativePlan(), () => { throw new Error('unexpected change'); }, () => unavailable++, native.factory);
    expect(native.handles).toHaveLength(1);
    expect(native.handles[0]!.closes).toBe(1);
    native.handles[0]!.error();
    native.handles[0]!.emit(null);
    close();
    expect(unavailable).toBe(1);
    expect(native.handles[0]!.closes).toBe(1);
  });

  it('owns the new handle before error-listener registration and unref', () => {
    for (const point of ['on', 'unref', 'error-on', 'error-unref'] as const) {
      const native = fakeWatchers((handle) => {
        const action = () => {
          if (point.startsWith('error-')) handle.error();
          else throw new Error('installation failed');
        };
        if (point.endsWith('unref')) handle.unrefAction = action;
        else handle.onAction = action;
      });
      let unavailable = 0;
      const close = watchPreviewPlan(nativePlan(), () => { throw new Error('unexpected change'); }, () => unavailable++, native.factory);
      expect(native.handles).toHaveLength(1);
      expect(native.handles[0]!.closes).toBe(1);
      expect(unavailable).toBe(1);
      close();
    }
  });

  it('ignores installation events and closes idempotently despite reentrant callbacks or cleanup throws', () => {
    const native = fakeWatchers((handle) => {
      handle.emit(null);
      handle.closeAction = () => {
        handle.emit(null);
        handle.error();
        throw new Error('close failed');
      };
    });
    let changes = 0;
    let unavailable = 0;
    const close = watchPreviewPlan(nativePlan(), () => changes++, () => unavailable++, native.factory);
    expect(changes).toBe(0);
    native.handles[0]!.emit('package.json');
    expect(changes).toBe(1);
    close();
    close();
    for (const handle of native.handles) {
      handle.emit(null);
      handle.error();
    }
    expect(changes).toBe(1);
    expect(unavailable).toBe(0);
    expect(native.handles.map((handle) => handle.closes)).toEqual([1, 1]);
  });
});
