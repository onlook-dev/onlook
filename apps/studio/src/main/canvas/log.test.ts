import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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

  it('repairs an interrupted trailing JSONL append before writing another entry', async () => {
    const path = join(root, 'interrupted.json');
    await appendCanvasLog(path, entries(2));
    appendFileSync(path, '{"revision":');
    expect(readCanvasLog(path)).toEqual(entries(2));
    await appendCanvasLog(path, entries(1));
    expect(await createCanvasLog(path).read()).toEqual([...entries(2), ...entries(1)]);
  });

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
    expect(readFileSync(path, 'utf8').trimEnd().split('\n')).toHaveLength(expected.length + 1);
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
