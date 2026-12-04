import { describe, expect, test } from 'bun:test';
import type { OutsideAgentGesture } from '@studio/events';
import { withGesture, withoutCursor } from './gestures.js';

type Result = { content: unknown[]; isError?: boolean };

function deferred(): { promise: Promise<Result>; resolve: (result: Result) => void } {
  let resolve!: (result: Result) => void;
  const promise = new Promise<Result>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function recorder() {
  const sent: OutsideAgentGesture[] = [];
  let seq = 0;
  return { sent, sink: { next: () => (seq += 1), send: (gesture: OutsideAgentGesture) => sent.push(gesture) } };
}

const words = (sent: OutsideAgentGesture[]): string[] =>
  sent.map((g) => (g.kind === 'brace' ? `brace:${g.change}#${String(g.seq)}` : g.kind === 'land' ? `land:${g.change}:${g.ok ? 'ok' : 'refused'}:${String(g.nodeId)}#${String(g.seq)}` : `${g.kind}:${g.nodeId}`));

describe("an outside agent's canvas calls play as gestures (ONL-3478)", () => {
  test('a resize glides nothing: its Frame keeps its corner, so no hold or carry plays', async () => {
    const { sent, sink } = recorder();
    await withGesture('resize_frame', 'f1', sink, () => Promise.resolve({ content: [] }));
    expect(sent).toEqual([]);
  });

  test('a read traces the Frame while the read runs', async () => {
    const { sent, sink } = recorder();
    const call = deferred();
    const answered = withGesture('read_frame', 'f1', sink, () => call.promise);
    expect(words(sent)).toEqual(['trace:f1']);
    call.resolve({ content: [] });
    await answered;
    expect(words(sent)).toEqual(['trace:f1']);
  });

  test("a capture's shutter starts only once the capture has answered, so it never reaches the agent's image", async () => {
    const { sent, sink } = recorder();
    const call = deferred();
    const answered = withGesture('capture_frame', 'f1', sink, () => call.promise);
    expect(sent).toEqual([]);
    call.resolve({ content: [] });
    await answered;
    expect(words(sent)).toEqual(['shutter:f1']);
  });

  test('a refused capture plays no shutter', async () => {
    const { sent, sink } = recorder();
    await withGesture('capture_frame', 'f1', sink, () => Promise.resolve({ content: [], isError: true }));
    expect(sent).toEqual([]);
  });

  test('a change braces the canvas before it lands and lands after, under one seq', async () => {
    const { sent, sink } = recorder();
    const call = deferred();
    const answered = withGesture('move_frame', 'f1', sink, () => call.promise);
    expect(words(sent)).toEqual(['brace:move#1']);
    call.resolve({ content: [] });
    await answered;
    expect(words(sent)).toEqual(['brace:move#1', 'land:move:ok:f1#1']);
  });

  test('each kind of change gets its own gesture, and a creation needs no object named', async () => {
    const changes: [string, string | undefined, string][] = [
      ['move_frames', 'f1', 'move'],
      ['remove_frame', 'f1', 'remove'],
      ['remove_frames', 'f1', 'remove'],
      ['move_nodes_to_page', 'f1', 'remove'],
      ['create_frame', undefined, 'draw'],
      ['create_section', undefined, 'draw'],
      ['duplicate_frames', 'f1', 'appear'],
      ['create_text', undefined, 'appear'],
      ['create_image', undefined, 'appear'],
    ];
    for (const [tool, named, change] of changes) {
      const { sent, sink } = recorder();
      await withGesture(tool, named, sink, () => Promise.resolve({ content: [] }));
      expect(words(sent)).toEqual([`brace:${change}#1`, `land:${change}:ok:${String(named ?? null)}#1`]);
    }
  });

  test('a creation lands naming the object the tool made, so its marquee goes to that one', async () => {
    const { sent, sink } = recorder();
    let made: string | undefined;
    await withGesture('create_frame', undefined, sink, () => {
      made = 'f9';
      return Promise.resolve({ content: [] });
    }, () => made);
    expect(words(sent)).toEqual(['brace:draw#1', 'land:draw:ok:f9#1']);
  });

  test('a refused change lands refused, so the canvas lets go at once', async () => {
    const { sent, sink } = recorder();
    await withGesture('remove_frame', 'f1', sink, () => Promise.resolve({ content: [], isError: true }));
    expect(words(sent)).toEqual(['brace:remove#1', 'land:remove:refused:f1#1']);
  });

  test('a change that throws still lets go of the canvas', async () => {
    const { sent, sink } = recorder();
    await expect(withGesture('move_frame', 'f1', sink, () => Promise.reject(new Error('gone')))).rejects.toThrow('gone');
    expect(words(sent)).toEqual(['brace:move#1', 'land:move:refused:f1#1']);
  });

  test('a call that names no object, or earns no gesture, plays nothing and answers as it would', async () => {
    const { sent, sink } = recorder();
    const result = { content: ['x'] };
    expect(await withGesture('read_frame', undefined, sink, () => Promise.resolve(result))).toBe(result);
    expect(await withGesture('rename_frame', 'f1', sink, () => Promise.resolve(result))).toBe(result);
    expect(sent).toEqual([]);
  });

  test("a session that does not hold the Project's cursor plays its changes without it, and traces nothing", () => {
    expect(withoutCursor({ seq: 1, kind: 'trace', nodeId: 'f1' })).toBeNull();
    expect(withoutCursor({ seq: 2, kind: 'brace', change: 'draw' })).toEqual({ seq: 2, kind: 'brace', change: 'draw', cursor: false });
    expect(withoutCursor({ seq: 3, kind: 'shutter', nodeId: 'f1' })).toEqual({ seq: 3, kind: 'shutter', nodeId: 'f1' });
  });
});
