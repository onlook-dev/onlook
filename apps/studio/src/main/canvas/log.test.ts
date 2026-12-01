import { appendFileSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'bun:test';
import type { CanvasOpEntry } from '@studio/events';
import { appendCanvasLog, CANVAS_HISTORY_MAX_ENTRIES, createCanvasLog, readCanvasLog, trimCanvasHistory } from './log.js';

const root = mkdtempSync(join(tmpdir(), 'canvas-history-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function entries(count: number, batchId?: string): CanvasOpEntry[] {
  return Array.from({ length: count }, (_entry, index): CanvasOpEntry => ({
    revision: index + 1,
    at: '2026-10-15T00:00:00.000Z',
    author: 'user',
    op: { type: 'move', id: `node-${index}`, x: index, y: 0 },
    prior: { kind: 'fields', id: `node-${index}`, fields: { x: 0, y: 0 } },
    ...(batchId === undefined ? {} : { batchId }),
  }));
}

describe('bounded Canvas history', () => {
  it('drops entire oldest batches and an individual batch exceeding the cap', () => {
    const history = [...entries(3, 'old'), ...entries(2, 'new')];
    trimCanvasHistory(history, 4);
    expect(history).toEqual(entries(2, 'new'));
    const oversized = entries(5, 'oversized');
    trimCanvasHistory(oversized, 4);
    expect(oversized).toEqual([]);
  });

  it('caps legacy history on read and writes a versioned bounded tail across reopen', async () => {
    const path = join(root, 'bounded.json');
    writeFileSync(path, JSON.stringify([...entries(3, 'old'), ...entries(CANVAS_HISTORY_MAX_ENTRIES - 1, 'tail')]));
    expect(readCanvasLog(path)).toHaveLength(CANVAS_HISTORY_MAX_ENTRIES - 1);
    await appendCanvasLog(path, entries(2, 'latest'));
    expect(readCanvasLog(path)).toEqual(entries(2, 'latest'));
    expect(JSON.parse(readFileSync(path, 'utf8').split('\n')[0]!).format).toBe('canvas-history');
  });

  it('never truncates or overwrites a future history', async () => {
    const path = join(root, 'future.json');
    const original = JSON.stringify({ version: 99, data: entries(CANVAS_HISTORY_MAX_ENTRIES + 1) });
    writeFileSync(path, original);
    expect(readCanvasLog(path)).toEqual([]);
    await appendCanvasLog(path, entries(1));
    expect(readFileSync(path, 'utf8')).toBe(original);
  });

  for (const format of ['outer', 'inline', 'wrapped-inline'] as const) {
    for (const replacement of ['in-place', 'rename'] as const) {
      it(`a warm owner preserves a ${format} future ${replacement} replacement`, async () => {
        const path = join(root, `restored-future-${format}-${replacement}.json`);
        const writer = createCanvasLog(path);
        await writer.append(entries(1));
        expect(await writer.read()).toEqual(entries(1));
        const future = { version: 99, format: 'canvas-history' };
        const original = format === 'outer' ? JSON.stringify({ version: 99, data: entries(2) })
          : format === 'inline' ? `${JSON.stringify(future)}\n` : JSON.stringify({ version: 1, data: future });
        if (replacement === 'rename') {
          writeFileSync(`${path}.restored`, original);
          renameSync(`${path}.restored`, path);
        } else {
          writeFileSync(path, original);
        }

        await writer.append(entries(2));
        expect(readFileSync(path, 'utf8')).toBe(original);
        expect(await writer.read()).toEqual([]);

        writeFileSync(path, JSON.stringify({ version: 1, data: entries(3) }));
        await writer.append(entries(2));
        expect(await writer.read()).toEqual([...entries(3), ...entries(2)]);
        expect(await createCanvasLog(path).read()).toEqual([...entries(3), ...entries(2)]);
      });
    }
  }

  for (const format of ['legacy', 'outer', 'inline'] as const) {
    it(`reloads a supported ${format} replacement before reading and appending`, async () => {
      const path = join(root, `restored-supported-${format}.json`);
      const writer = createCanvasLog(path);
      await writer.append(entries(1));
      const restored = entries(3, 'restored');
      const original = format === 'legacy' ? JSON.stringify(restored)
        : format === 'outer' ? JSON.stringify({ version: 1, data: restored })
          : '{"version":1,"format":"canvas-history"}\n' + restored.map((entry) => `${JSON.stringify(entry)}\n`).join('');
      writeFileSync(`${path}.restored`, original);
      renameSync(`${path}.restored`, path);

      expect(await writer.read()).toEqual(restored);
      await writer.append(entries(2));
      const expected = [...restored, ...entries(2)];
      expect(await writer.read()).toEqual(expected);
      expect(await createCanvasLog(path).read()).toEqual(expected);
    });
  }

  it('appends JSONL without replacing the file and loads identical history after restart', async () => {
    const path = join(root, 'append-only.json');
    const writer = createCanvasLog(path);
    await writer.append(entries(1));
    const before = readFileSync(path, 'utf8');
    const inode = statSync(path).ino;
    await writer.append(entries(2));
    expect(statSync(path).ino).toBe(inode);
    expect(readFileSync(path, 'utf8')).toBe(before + entries(2).map((entry) => `${JSON.stringify(entry)}\n`).join(''));
    expect(await createCanvasLog(path).read()).toEqual([...entries(1), ...entries(2)]);
  });

  it('retains queued history in order without changing caller arrays', async () => {
    const path = join(root, 'queued.json');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const writer = createCanvasLog(path, async () => { await gate; return true; });
    const first = entries(1);
    const second = entries(2);
    const waits = [writer.append(first), writer.append(second)];
    await Promise.resolve();
    const pending = entries(1_000);
    waits.push(...pending.map((entry) => writer.append([entry])));
    release();
    await Promise.all(waits);
    expect(first).toEqual(entries(1));
    expect(second).toEqual(entries(2));
    expect(await writer.read()).toEqual([...first, ...second, ...pending]);
    expect(await createCanvasLog(path).read()).toEqual([...first, ...second, ...pending]);
  });

  it('repairs an interrupted trailing JSONL append before writing another entry', async () => {
    const path = join(root, 'interrupted.json');
    await appendCanvasLog(path, entries(2));
    appendFileSync(path, '{"revision":');
    expect(readCanvasLog(path)).toEqual(entries(2));
    await appendCanvasLog(path, entries(1));
    expect(await createCanvasLog(path).read()).toEqual([...entries(2), ...entries(1)]);
  });

  it('drops an entire torn batch record and repairs the tail before appending a complete batch', async () => {
    const path = join(root, 'interrupted-batch.json');
    const writer = createCanvasLog(path);
    const prefix = entries(2, 'committed');
    const interrupted = entries(2, 'interrupted');
    const later = entries(2, 'later');
    await writer.append(prefix);
    const partial = JSON.stringify(interrupted).slice(0, -8);
    appendFileSync(path, partial);

    expect(readCanvasLog(path)).toEqual(prefix);
    expect(await writer.read()).toEqual(prefix);
    await writer.append(later);
    const expected = [...prefix, ...later];
    expect(await writer.read()).toEqual(expected);
    expect(await createCanvasLog(path).read()).toEqual(expected);
    const records = readFileSync(path, 'utf8').trimEnd().split('\n').slice(1).map((line) => JSON.parse(line) as unknown);
    expect(records).toEqual([prefix, later]);
    expect(records.flat()).toEqual(expected);
  });

  it('reads legacy individual records alongside grouped batches and unbatched records', async () => {
    const path = join(root, 'mixed-records.json');
    const legacy = entries(2, 'legacy');
    writeFileSync(path, '{"version":1,"format":"canvas-history"}\n' + legacy.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
    const writer = createCanvasLog(path);
    const grouped = entries(2, 'grouped');
    const unbatched = entries(1);
    await writer.append([...grouped, ...unbatched]);
    const records = readFileSync(path, 'utf8').trimEnd().split('\n').slice(1).map((line) => JSON.parse(line) as unknown);
    expect(records).toEqual([...legacy, grouped, ...unbatched]);
    expect(await createCanvasLog(path).read()).toEqual([...legacy, ...grouped, ...unbatched]);
  });

  for (const { name, record } of [
    { name: 'empty', record: [] },
    { name: 'unbatched', record: entries(2) },
    { name: 'mixed-batches', record: [...entries(1, 'first'), ...entries(1, 'second')] },
    { name: 'invalid-entry', record: [{}] },
  ]) {
    it(`rejects an invalid complete ${name} batch record`, async () => {
      const path = join(root, `invalid-batch-${name}.json`);
      writeFileSync(path, '{"version":1,"format":"canvas-history"}\n' + `${JSON.stringify(record)}\n`);
      expect(await createCanvasLog(path).read()).toEqual([]);
    });
  }

  it('compacts occasionally without splitting batches or changing the retained tail', async () => {
    const path = join(root, 'compact.json');
    const writer = createCanvasLog(path);
    await writer.append(entries(4_999, 'old'));
    const before = statSync(path).ino;
    await writer.append(entries(500, 'middle'));
    expect(statSync(path).ino).toBe(before);
    await writer.append(entries(501, 'latest'));
    expect(statSync(path).ino).not.toBe(before);
    const expected = [...entries(500, 'middle'), ...entries(501, 'latest')];
    expect(await createCanvasLog(path).read()).toEqual(expected);
    expect(readFileSync(path, 'utf8').trimEnd().split('\n')).toHaveLength(3);
  });

  it('rejects a complete corrupt line instead of replaying undo across a gap', async () => {
    const path = join(root, 'gap.json');
    await appendCanvasLog(path, entries(1));
    appendFileSync(path, '{}\n');
    expect(await createCanvasLog(path).read()).toEqual([]);
    await appendCanvasLog(path, entries(2));
    expect(readCanvasLog(path)).toEqual(entries(2));
  });

  it('preserves a future JSONL history on append', async () => {
    const path = join(root, 'future-jsonl.json');
    const original = '{"version":99,"format":"canvas-history"}\n';
    writeFileSync(path, original);
    await appendCanvasLog(path, entries(1));
    expect(readFileSync(path, 'utf8')).toBe(original);
  });
});
