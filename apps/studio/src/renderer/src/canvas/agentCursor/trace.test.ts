import { describe, expect, test } from 'bun:test';
import { pathAt, pathEnd, type Box, type Point } from './motion.js';
import { tracePath, TRACE_LAP_MS } from './trace.js';

const BOX: Box = { x: 100, y: 70, width: 400, height: 330 };

function outside(box: Box, p: Point): number {
  const dx = Math.max(box.x - p.x, 0, p.x - (box.x + box.width));
  const dy = Math.max(box.y - p.y, 0, p.y - (box.y + box.height));
  return Math.hypot(dx, dy);
}

function lap(box: Box, zoom: number, seed = 3) {
  const path = tracePath(box, { x: box.x + box.width / 2, y: box.y + box.height / 2 }, { x: 0, y: 0 }, { zoom, now: 0, seed });
  const lapStart = path.find((segment) => segment.linear === true)!.startedAt;
  const samples: { at: number; pos: Point }[] = [];
  for (let at = lapStart; at <= pathEnd(path); at += 8) samples.push({ at, pos: pathAt(path, at).pos });
  return { path, lapStart, samples };
}

describe("the trace a read plays around the Frame (ONL-3478)", () => {
  test('one lap takes as long as a hand takes, for a small Frame and a huge one', () => {
    for (const [box, zoom] of [[{ ...BOX, width: 120, height: 90 }, 0.5], [BOX, 1], [{ ...BOX, width: 4_000, height: 3_000 }, 2]] as const) {
      const { path, lapStart } = lap(box, zoom);
      const ms = pathEnd(path) - lapStart;
      expect(ms).toBeGreaterThanOrEqual(TRACE_LAP_MS.min);
      expect(ms).toBeLessThanOrEqual(TRACE_LAP_MS.max * 1.1);
    }
  });

  test('stays just off the edge, wandering in screen px whatever the zoom', () => {
    for (const zoom of [0.25, 1, 3]) {
      const distances = lap(BOX, zoom).samples.map(({ pos }) => outside(BOX, pos) * zoom);
      expect(Math.min(...distances)).toBeGreaterThanOrEqual(0.5);
      expect(Math.max(...distances)).toBeLessThanOrEqual(13.5);
      expect(Math.max(...distances) - Math.min(...distances)).toBeGreaterThan(3);
    }
  });

  test('goes all the way round', () => {
    const centre = { x: BOX.x + BOX.width / 2, y: BOX.y + BOX.height / 2 };
    let turned = 0;
    const { samples } = lap(BOX, 1);
    for (let i = 1; i < samples.length; i += 1) {
      const a = Math.atan2(samples[i - 1]!.pos.y - centre.y, samples[i - 1]!.pos.x - centre.x);
      const b = Math.atan2(samples[i]!.pos.y - centre.y, samples[i]!.pos.x - centre.x);
      turned += Math.atan2(Math.sin(b - a), Math.cos(b - a));
    }
    expect(Math.abs(turned)).toBeGreaterThan(Math.PI * 2);
  });

  test('slows into the corners', () => {
    const { samples } = lap(BOX, 1);
    const corners = [
      { x: BOX.x, y: BOX.y },
      { x: BOX.x + BOX.width, y: BOX.y },
      { x: BOX.x + BOX.width, y: BOX.y + BOX.height },
      { x: BOX.x, y: BOX.y + BOX.height },
    ];
    const near: number[] = [];
    const mid: number[] = [];
    for (let i = 1; i < samples.length; i += 1) {
      const speed = Math.hypot(samples[i]!.pos.x - samples[i - 1]!.pos.x, samples[i]!.pos.y - samples[i - 1]!.pos.y);
      const corner = Math.min(...corners.map((c) => Math.hypot(samples[i]!.pos.x - c.x, samples[i]!.pos.y - c.y)));
      if (corner < 25) near.push(speed);
      else if (corner > 120) mid.push(speed);
    }
    const mean = (values: number[]): number => values.reduce((a, b) => a + b, 0) / values.length;
    expect(near.length).toBeGreaterThan(0);
    expect(mean(near)).toBeLessThan(mean(mid) * 0.75);
  });

  test('never jumps, from the reach into the lap and all the way round', () => {
    const { path } = lap(BOX, 1);
    let last = pathAt(path, 0).pos;
    for (let at = 8; at <= pathEnd(path); at += 8) {
      const pos = pathAt(path, at).pos;
      expect(Math.hypot(pos.x - last.x, pos.y - last.y)).toBeLessThan(40);
      last = pos;
    }
  });

  test('the same move traces the same way, another move another way', () => {
    expect(lap(BOX, 1, 3).path).toEqual(lap(BOX, 1, 3).path);
    expect(lap(BOX, 1, 4).path).not.toEqual(lap(BOX, 1, 3).path);
  });
});
