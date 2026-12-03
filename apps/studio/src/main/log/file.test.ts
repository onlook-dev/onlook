import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, WriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, spyOn } from 'bun:test';
import { createLogFile } from './file.js';

const made: string[] = [];

function dir(): string {
  const d = mkdtempSync(join(tmpdir(), 'studio-logfile-'));
  made.push(d);
  return d;
}

afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

describe('createLogFile', () => {
  it('coalesces a same-turn logging burst and reuses the open stream for later writes', async () => {
    const file = createLogFile(dir());
    const originalWrite = WriteStream.prototype.write;
    const streams = new Set<WriteStream>();
    const chunks: string[] = [];
    const writeSpy = spyOn(WriteStream.prototype, 'write').mockImplementation(function (this: WriteStream, ...args: unknown[]): boolean {
      streams.add(this);
      chunks.push(String(args[0]));
      return Reflect.apply(originalWrite, this, args);
    });
    const lines = Array.from({ length: 200 }, (_, index) => `line ${index}\n`);
    try {
      for (const line of lines) file.append(line);
      expect(chunks).toEqual([]);
      await file.flush();
      expect(chunks).toEqual([lines.join('')]);
      file.append('later\n');
      await file.flush();
      expect(chunks).toEqual([lines.join(''), 'later\n']);
      expect(streams.size).toBe(1);
      expect(readFileSync(file.path, 'utf8')).toBe(`${lines.join('')}later\n`);
    } finally {
      writeSpy.mockRestore();
      await file.close();
    }
  });

  it('rotates past the cap, keeps the history bound, and the current file starts fresh', async () => {
    const d = dir();
    const file = createLogFile(d, { maxBytes: 100, history: 2 });
    const line = (n: number): string => `${String(n).padStart(2, '0')}${'x'.repeat(37)}\n`; // 40 bytes
    for (let n = 1; n <= 8; n += 1) file.append(line(n));
    await file.close();
    expect(readFileSync(join(d, 'studio.log'), 'utf8')).toBe(line(7) + line(8));
    expect(readFileSync(join(d, 'studio.log.1'), 'utf8')).toBe(line(5) + line(6));
    expect(readFileSync(join(d, 'studio.log.2'), 'utf8')).toBe(line(3) + line(4));
    expect(existsSync(join(d, 'studio.log.3'))).toBe(false);
  });

  it('a rotated file and the fresh one are both mode 0600', async () => {
    const d = dir();
    const file = createLogFile(d, { maxBytes: 10, history: 1 });
    file.append('aaaaaaaa\n');
    file.append('bbbbbbbb\n');
    await file.close();
    expect(statSync(join(d, 'studio.log')).mode & 0o777).toBe(0o600);
    expect(statSync(join(d, 'studio.log.1')).mode & 0o777).toBe(0o600);
  });

  it('a line larger than the cap still lands', async () => {
    const d = dir();
    const file = createLogFile(d, { maxBytes: 10, history: 1 });
    file.append('a'.repeat(50));
    await file.close();
    expect(readFileSync(join(d, 'studio.log'), 'utf8')).toHaveLength(50);
  });

  it("resumes an existing file's size on a relaunch", async () => {
    const d = dir();
    const first = createLogFile(d, { maxBytes: 20, history: 1 });
    first.append('1234567890\n');
    await first.close();
    const relaunched = createLogFile(d, { maxBytes: 20, history: 1 });
    relaunched.append('1234567890\n');
    relaunched.append('x\n');
    await relaunched.close();
    expect(readFileSync(join(d, 'studio.log'), 'utf8')).toBe('1234567890\nx\n');
    expect(readFileSync(join(d, 'studio.log.1'), 'utf8')).toBe('1234567890\n');
  });
  it('crash flush keeps buffered and in-flight log lines exactly once', async () => {
    const file = createLogFile(dir());
    file.append('buffered\n');
    file.flushSync();
    expect(readFileSync(file.path, 'utf8')).toBe('buffered\n');
    file.append('in-flight\n');
    await Promise.resolve();
    file.append('last\n');
    file.flushSync();
    expect(readFileSync(file.path, 'utf8')).toBe('buffered\nin-flight\nlast\n');
    file.append('after\n');
    await file.close();
    expect(readFileSync(file.path, 'utf8')).toBe('buffered\nin-flight\nlast\nafter\n');
  });

  it('crash flush during the rotation stream-end handoff keeps every byte once and accepts more writes', async () => {
    const directory = dir();
    const file = createLogFile(directory, { maxBytes: 16, history: 2 });
    const first = 'first: 雪\n';
    const second = 'second: 火\n';
    const third = 'third: 水\n';
    const after = 'after: 風\n';
    file.append(first);
    await file.flush();
    file.append(second);
    await file.flush();
    expect(readFileSync(`${file.path}.1`)).toEqual(Buffer.from(first));
    expect(readFileSync(file.path)).toEqual(Buffer.from(second));

    const originalEnd = WriteStream.prototype.end;
    let releaseEnd: (() => void) | undefined;
    let signalHandoff: () => void = () => {};
    const handoff = new Promise<void>((resolve) => { signalHandoff = resolve; });
    const endSpy = spyOn(WriteStream.prototype, 'end').mockImplementation(function (this: WriteStream, ...args: unknown[]): WriteStream {
      if (releaseEnd !== undefined) return Reflect.apply(originalEnd, this, args);
      let released = false;
      releaseEnd = () => {
        if (released) return;
        released = true;
        Reflect.apply(originalEnd, this, args);
      };
      signalHandoff();
      return this;
    });
    try {
      file.append(third);
      const rotating = file.flush();
      await handoff;
      file.flushSync();
      expect(readFileSync(`${file.path}.1`)).toEqual(Buffer.from(first));
      expect(readFileSync(file.path)).toEqual(Buffer.from(second + third));
      releaseEnd!();
      await rotating;
      expect(readFileSync(`${file.path}.1`)).toEqual(Buffer.from(first));
      expect(readFileSync(file.path)).toEqual(Buffer.from(second + third));
      expect(existsSync(`${file.path}.2`)).toBe(false);
      file.append(after);
      await file.close();
      expect(readFileSync(`${file.path}.2`)).toEqual(Buffer.from(first));
      expect(readFileSync(`${file.path}.1`)).toEqual(Buffer.from(second + third));
      expect(readFileSync(file.path)).toEqual(Buffer.from(after));
      expect(existsSync(`${file.path}.3`)).toBe(false);
    } finally {
      endSpy.mockRestore();
      releaseEnd?.();
      await file.close();
    }
  });
});
