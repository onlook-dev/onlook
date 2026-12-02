import { closeSync, constants, createWriteStream, fchmodSync, fsyncSync, fstatSync, mkdirSync, openSync, renameSync, rmSync, writeSync, type WriteStream } from 'node:fs';
import { join } from 'node:path';

export const LOG_FILE_NAME = 'studio.log';
const LOG_MAX_BYTES = 2 * 1024 * 1024;
const LOG_HISTORY = 2;

export interface LogFile {
  append(line: string): void;
  flush(): Promise<void>;
  flushSync(): void;
  close(): Promise<void>;
  readonly path: string;
}

interface Sink {
  fd: number;
  stream: WriteStream;
  size: number;
}
interface Run {
  task?: Promise<void>;
  writing?: { sink: Sink; line: string; offset: number; count: number };
}
type WriterState = { phase: 'idle' } | { phase: 'writing'; run: Run } | { phase: 'closed' };

export function createLogFile(dir: string, options: { maxBytes?: number; history?: number } = {}): LogFile {
  const maxBytes = options.maxBytes ?? LOG_MAX_BYTES;
  const history = options.history ?? LOG_HISTORY;
  const path = join(dir, LOG_FILE_NAME);
  let state: WriterState = { phase: 'idle' };
  let sink: Sink | undefined;
  const pending: string[] = [];
  const owns = (run: Run): boolean => state.phase === 'writing' && state.run === run;

  const open = (): Sink => {
    if (sink !== undefined) return sink;
    mkdirSync(dir, { recursive: true });
    const writable = openSync(path, constants.O_WRONLY | constants.O_CREAT, 0o600);
    try {
      fchmodSync(writable, 0o600);
      const size = fstatSync(writable).size;
      const stream = createWriteStream(path, { fd: writable, autoClose: false, start: size });
      stream.on('error', () => {});
      sink = { fd: writable, stream, size };
      return sink;
    } catch (error) {
      closeSync(writable);
      throw error;
    }
  };

  const retire = (current: Sink): Promise<void> => new Promise((resolve) => {
    const finish = (): void => {
      try { closeSync(current.fd); } catch {}
      resolve();
    };
    if (current.stream.destroyed) finish();
    else current.stream.end(finish);
  });

  const rotate = (): void => {
    try { rmSync(`${path}.${String(history)}`, { force: true }); } catch {}
    for (let index = history - 1; index >= 1; index -= 1) {
      try { renameSync(`${path}.${String(index)}`, `${path}.${String(index + 1)}`); } catch {}
    }
    try { renameSync(path, `${path}.1`); } catch {}
  };

  const drain = async (run: Run): Promise<void> => {
    try {
      while (owns(run) && pending.length > 0) {
        let current = open();
        let line = pending[0]!;
        let bytes = Buffer.byteLength(line);
        if (current.size > 0 && current.size + bytes > maxBytes) {
          sink = undefined;
          await retire(current);
          if (!owns(run)) return;
          rotate();
          current = open();
        }
        let count = 1;
        while (count < pending.length && current.size + bytes + Buffer.byteLength(pending[count]!) <= maxBytes) {
          line += pending[count]!;
          bytes += Buffer.byteLength(pending[count]!);
          count += 1;
        }
        run.writing = { sink: current, line, offset: current.size, count };
        await new Promise<void>((resolve, reject) => {
          current.stream.write(line, (error) => error ? reject(error) : resolve());
        });
        if (!owns(run)) return;
        current.size += bytes;
        pending.splice(0, count);
        run.writing = undefined;
      }
    } catch {
      if (!owns(run)) return;
      pending.length = 0;
      const failed = sink;
      sink = undefined;
      if (failed !== undefined) void retire(failed);
    } finally {
      if (owns(run)) state = { phase: 'idle' };
    }
  };

  const flush = (): Promise<void> => {
    if (state.phase === 'closed') return Promise.resolve();
    if (state.phase === 'idle') {
      if (pending.length === 0) return Promise.resolve();
      state = { phase: 'writing', run: {} };
    }
    const run = state.run;
    run.task ??= Promise.resolve().then(() => drain(run));
    return run.task;
  };

  return {
    path,
    append(line): void {
      if (state.phase === 'closed') return;
      pending.push(line);
      void flush();
    },
    flush,
    flushSync(): void {
      if (state.phase === 'closed') return;
      const run = state.phase === 'writing' ? state.run : undefined;
      state = { phase: 'idle' };
      try {
        if (run?.writing !== undefined) {
          const writing = run.writing;
          writeSync(writing.sink.fd, writing.line, writing.offset, 'utf8');
          writing.sink.size = writing.offset + Buffer.byteLength(writing.line);
          pending.splice(0, writing.count);
        }
        const current = open();
        for (const line of pending.splice(0)) {
          writeSync(current.fd, line, current.size, 'utf8');
          current.size += Buffer.byteLength(line);
        }
        fsyncSync(current.fd);
      } catch {}
      const previous = sink;
      sink = undefined;
      if (previous !== undefined) void retire(previous);
    },
    async close(): Promise<void> {
      await flush();
      state = { phase: 'closed' };
      const previous = sink;
      sink = undefined;
      if (previous !== undefined) await retire(previous);
    },
  };
}
