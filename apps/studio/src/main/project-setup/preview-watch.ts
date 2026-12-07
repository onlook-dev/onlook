import { lstatSync, statSync, watch, type WatchEventType } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { canonicalPath } from '../lib/canonical-path.js';
import { containedPath } from './state.js';

type PreviewWatchPlan = { key: string; inputs: ReadonlyMap<string, ReadonlySet<string>> };
type PreviewWatcher = {
  on(event: 'error', listener: (error: Error) => void): unknown;
  unref(): unknown;
  close(): void;
};
type PreviewWatcherFactory = (
  directory: string,
  options: { recursive: false },
  listener: (event: WatchEventType, filename: string | Buffer | null) => void,
) => PreviewWatcher;

export function previewWatchPlan(cwd: string, servers: readonly { cwd: string }[], stateDirectory?: string): PreviewWatchPlan {
  const inputs = new Map<string, Set<string>>();
  const base = canonicalPath(cwd);

  function entry(path: string): void {
    let directory = dirname(path);
    let name = basename(path);
    while (true) {
      try {
        if (statSync(directory).isDirectory()) break;
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
      const parent = dirname(directory);
      if (parent === directory) return;
      name = basename(directory);
      directory = parent;
    }
    directory = canonicalPath(directory);
    const names = inputs.get(directory) ?? new Set<string>();
    names.add(name);
    inputs.set(directory, names);
  }

  function aliases(path: string): void {
    let current = resolve(path);
    while (true) {
      try {
        if (lstatSync(current).isSymbolicLink()) entry(current);
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
      const parent = dirname(current);
      if (parent === current) return;
      current = parent;
    }
  }

  function input(path: string): void {
    entry(path);
    const target = canonicalPath(path);
    if (target !== resolve(path)) entry(target);
    aliases(path);
  }

  for (const server of servers) {
    let lexical: string;
    try {
      lexical = containedPath(cwd, server.cwd);
    } catch {
      continue;
    }
    let current = canonicalPath(lexical);
    const step = relative(base, current);
    if (step === '..' || step.startsWith('../') || isAbsolute(step)) continue;
    aliases(resolve(cwd, server.cwd));
    while (true) {
      input(join(current, 'package.json'));
      input(join(current, 'portless.json'));
      input(join(current, '.config', 'portless.json'));
      input(join(current, '.config'));
      entry(current);
      if (current === base) break;
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  if (stateDirectory !== undefined) {
    const state = resolve(stateDirectory);
    input(state);
    entry(canonicalPath(state));
    for (const name of ['proxy.pid', 'proxy.port', 'proxy.tls', 'proxy.tld', 'proxy.tlds', 'routes.json']) input(join(state, name));
  }

  const rows = [...inputs].sort(([left], [right]) => left.localeCompare(right)).map(([directory, names]) => {
    const info = statSync(directory, { bigint: true });
    return [directory, String(info.dev), String(info.ino), [...names].sort()];
  });
  return { key: JSON.stringify(rows), inputs };
}

export function watchPreviewPlan(
  plan: PreviewWatchPlan,
  changed: () => void,
  unavailable: () => void,
  watcherFactory: PreviewWatcherFactory = watch,
): () => void {
  const operation: { phase: 'installing' | 'watching' | 'closed' } = { phase: 'installing' };
  const handles: PreviewWatcher[] = [];
  const closed = (): boolean => operation.phase === 'closed';

  function close(): void {
    if (operation.phase === 'closed') return;
    operation.phase = 'closed';
    for (const handle of handles.splice(0)) {
      try {
        handle.close();
      } catch {}
    }
  }

  function failed(): void {
    if (operation.phase === 'closed') return;
    close();
    unavailable();
  }

  try {
    for (const [directory, names] of plan.inputs) {
      if (closed()) break;
      const handle = watcherFactory(directory, { recursive: false }, (_event, filename) => {
        if (operation.phase !== 'watching') return;
        if (filename === null || names.has(filename.toString())) changed();
      });
      handles.push(handle);
      handle.on('error', failed);
      if (closed()) break;
      handle.unref();
    }
    if (operation.phase === 'installing') operation.phase = 'watching';
  } catch {
    failed();
  }
  return close;
}
