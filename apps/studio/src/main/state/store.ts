import { renameSync } from 'node:fs';
import { join } from 'node:path';
import { eraseStateFile, readStateFile, writeStateFile, writeStateFileAsync, type StateFileRead } from './file.js';
import { createLatestWriter } from './latest-writer.js';
import { stateRoot } from './root.js';

/** Where a domain reports a file it could not read, set aside or save. */
export interface StateFaultLog {
  error(msg: string, fields?: Record<string, unknown>): void;
}

/** Until `reportStateFaultsTo` runs, a fault is dropped. */
const UNREPORTED: StateFaultLog = { error: () => undefined };

let logger = UNREPORTED;

export function reportStateFaultsTo(log: StateFaultLog): void {
  logger = log;
}

export interface DomainSpec<T> {
  name: string;
  version: number;
  fallback: () => T;
  readFuture?: (data: unknown) => T;
  /** `fromVersion` 0 is a pre-envelope file, the whole parsed value as `data`; throwing quarantines it. */
  migrate?: (data: unknown, fromVersion: number) => T;
  root?: () => string;
  debounceMs?: number;
}

export interface Domain<T> {
  read(): T;
  /** The last read fell back because the file could not be read or decoded, not because it was absent (ONL-2499). */
  degraded(): boolean;
  /** Throws on a failed write only when undebounced; a debounced write logs instead. */
  write(next: T): void;
  update(fn: (current: T) => T): void;
  subscribe(listener: (value: T) => void): () => void;
  flush(): Promise<void>;
  erase(): void | Promise<void>;
  reset(): Promise<void>;
}

type SaveSchedule = { phase: 'idle' } | { phase: 'scheduled'; timer: ReturnType<typeof setTimeout> } | { phase: 'sealed' };

const registry = new Set<Domain<unknown>>();

export function defineDomain<T>(spec: DomainSpec<T>): Domain<T> {
  const resolveRoot = spec.root ?? stateRoot;
  // Resolved per call: main's modules are imported before `app.whenReady()`, so a captured path is frozen.
  const filePath = (): string => join(resolveRoot(), `${spec.name}.json`);

  let cache: T | undefined;
  let cachePath: string | undefined;
  let fellBack = false;
  let schedule: SaveSchedule = { phase: 'idle' };
  const writers = new Map<string, ReturnType<typeof createLatestWriter<T>>>();
  const listeners = new Set<(value: T) => void>();

  const quarantine = (path: string, why: string): void => {
    const aside = `${path}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    try {
      renameSync(path, aside);
      logger.error('state file set aside; starting fresh', { name: spec.name, why, aside });
    } catch (err) {
      logger.error('state file could not be set aside', { name: spec.name, why, error: err });
    }
  };

  const decode = (decoded: Exclude<StateFileRead, { kind: 'missing' }>): { value: T; migrated: boolean } => {
    if (decoded.kind === 'future') {
      let value = spec.fallback();
      try {
        if (spec.readFuture !== undefined) value = spec.readFuture(decoded.data);
      } catch {
        value = spec.fallback();
      }
      return { value, migrated: false };
    }
    const { version, data } = decoded;
    if (version === spec.version) return { value: data as T, migrated: false };
    if (!spec.migrate) throw new Error('unversioned file with no migration');
    return { value: spec.migrate(data, version), migrated: true };
  };

  const load = (): T => {
    if (cache !== undefined) return cache;
    const path = filePath();
    cachePath = path;

    let saved: StateFileRead;
    try {
      saved = readStateFile(path, spec.version);
    } catch (err) {
      if (err instanceof SyntaxError) quarantine(path, `could not be read (${String(err)})`);
      fellBack = (err as NodeJS.ErrnoException).code !== 'ENOENT';
      cache = spec.fallback();
      return cache;
    }
    if (saved.kind === 'missing') {
      fellBack = false;
      cache = spec.fallback();
      return cache;
    }

    try {
      const decoded = decode(saved);
      fellBack = false;
      cache = decoded.value;
      // Written back, or a clock-stamping migration reruns every launch and re-stamps every project as just-opened (ONL-1913).
      if (decoded.migrated) {
        const written = persist();
        if (!written.ok) {
          logger.error('migration could not be saved', { name: spec.name, error: written.err });
        }
      }
    } catch (err) {
      quarantine(path, `could not be read (${String(err)})`);
      fellBack = true;
      cache = spec.fallback();
    }
    return cache;
  };

  const persist = (): { ok: true } | { ok: false; err: unknown } => {
    if (schedule.phase === 'scheduled') {
      clearTimeout(schedule.timer);
      schedule = { phase: 'idle' };
    }
    if (cache === undefined) return { ok: true };
    // Sealed is not a failure: the write was never meant to land.
    if (schedule.phase === 'sealed') return { ok: true };
    try {
      writeStateFile(cachePath ?? filePath(), spec.version, cache);
      return { ok: true };
    } catch (err) {
      return { ok: false, err };
    }
  };

  const persistAsync = (): Promise<void> => {
    if (schedule.phase === 'scheduled') {
      clearTimeout(schedule.timer);
      schedule = { phase: 'idle' };
    }
    if (cache === undefined || schedule.phase === 'sealed') return Promise.resolve();
    const path = cachePath ?? filePath();
    let writer = writers.get(path);
    if (writer === undefined) {
      writer = createLatestWriter<T>(async (value, signal) => { await writeStateFileAsync(path, spec.version, value, {}, signal); });
      writers.set(path, writer);
    }
    return writer.enqueue(cache).catch((err: unknown) => {
      logger.error('write failed', { name: spec.name, error: err });
    });
  };

  const domain: Domain<T> = {
    read: load,

    degraded() {
      load();
      return fellBack;
    },

    write(next) {
      fellBack = false;
      cachePath = filePath();
      cache = next;
      for (const listener of listeners) listener(next);

      if (spec.debounceMs !== undefined && spec.debounceMs > 0) {
        if (schedule.phase === 'sealed') return;
        if (schedule.phase === 'scheduled') clearTimeout(schedule.timer);
        const timer = setTimeout(() => { void persistAsync(); }, spec.debounceMs);
        schedule = { phase: 'scheduled', timer };
        return;
      }

      const result = persist();
      if (!result.ok) throw result.err;
    },

    update(fn) {
      domain.write(fn(load()));
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    flush() {
      const pending = schedule.phase === 'scheduled' ? persistAsync() : Promise.resolve();
      return Promise.all([pending, ...[...writers.values()].map((writer) => writer.flush().catch(() => undefined))]).then(() => undefined);
    },

    erase() {
      // The seal outlives the unlink: the quit flush and a still-live renderer would write the file back (ONL-1944).
      if (schedule.phase === 'scheduled') clearTimeout(schedule.timer);
      schedule = { phase: 'sealed' };
      fellBack = false;
      cachePath = filePath();
      cache = spec.fallback();
      const path = filePath();
      if (writers.size === 0) {
        eraseStateFile(path, spec.version);
        return;
      }
      for (const writer of writers.values()) writer.cancel();
      return Promise.all([...writers.values()].map((writer) => writer.flush().catch(() => undefined))).then(() => {
        eraseStateFile(path, spec.version);
      });
    },

    reset() {
      const flushed = domain.flush();
      fellBack = false;
      cache = undefined;
      cachePath = undefined;
      return flushed;
    },
  };

  registry.add(domain as Domain<unknown>);
  return domain;
}

export async function flushAllDomains(): Promise<void> {
  await Promise.all([...registry].map((domain) => domain.flush()));
}
