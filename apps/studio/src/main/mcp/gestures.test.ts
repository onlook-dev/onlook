import { describe, expect, test } from 'bun:test';
import { withGesture } from './gestures.js';

type Result = { content: unknown[]; isError?: boolean };

function deferred(): { promise: Promise<Result>; resolve: (result: Result) => void } {
  let resolve!: (result: Result) => void;
  const promise = new Promise<Result>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function recorder(): { played: string[]; play: (kind: string, nodeId: string) => void } {
  const played: string[] = [];
  return { played, play: (kind, nodeId) => played.push(`${kind}:${nodeId}`) };
}

describe("an outside agent's canvas calls play as gestures (ONL-3478)", () => {
  test('a read traces the Frame while the read runs', async () => {
    const { played, play } = recorder();
    const call = deferred();
    const answered = withGesture('read_frame', 'f1', play, () => call.promise);
    expect(played).toEqual(['trace:f1']);
    call.resolve({ content: [] });
    await answered;
    expect(played).toEqual(['trace:f1']);
  });

  test("a capture's shutter starts only once the capture has answered, so it never reaches the agent's image", async () => {
    const { played, play } = recorder();
    const call = deferred();
    const answered = withGesture('capture_frame', 'f1', play, () => call.promise);
    expect(played).toEqual([]);
    call.resolve({ content: [] });
    await answered;
    expect(played).toEqual(['shutter:f1']);
  });

  test('a refused capture plays no shutter', async () => {
    const { played, play } = recorder();
    await withGesture('capture_frame', 'f1', play, () => Promise.resolve({ content: [], isError: true }));
    expect(played).toEqual([]);
  });

  test('a call that names no object, or earns no gesture, plays nothing and answers as it would', async () => {
    const { played, play } = recorder();
    const result = { content: ['x'] };
    expect(await withGesture('read_frame', undefined, play, () => Promise.resolve(result))).toBe(result);
    expect(await withGesture('rename_frame', 'f1', play, () => Promise.resolve(result))).toBe(result);
    expect(played).toEqual([]);
  });
});
