interface LoafScriptEntry {
  forcedStyleAndLayoutDuration?: number;
}

export interface LoafEntry {
  startTime: number;
  duration: number;
  blockingDuration?: number;
  styleAndLayoutStart?: number;
  scripts?: readonly LoafScriptEntry[];
}

export interface LongFrame {
  start: number;
  end: number;
  blockingMs: number;
  styleLayoutMs: number;
  forcedStyleLayoutMs: number;
}

export function longFrame(entry: LoafEntry): LongFrame {
  const end = entry.startTime + entry.duration;
  let forcedStyleLayoutMs = 0;
  for (const script of entry.scripts ?? []) {
    forcedStyleLayoutMs += script.forcedStyleAndLayoutDuration ?? 0;
  }
  return {
    start: entry.startTime,
    end,
    blockingMs: entry.blockingDuration ?? Math.max(0, entry.duration - 50),
    styleLayoutMs: entry.styleAndLayoutStart === undefined ? 0 : Math.max(0, end - entry.styleAndLayoutStart),
    forcedStyleLayoutMs,
  };
}

export interface LongFrameTotals {
  count: number;
  blockingMs: number;
  styleLayoutMs: number;
  forcedStyleLayoutMs: number;
}

export function overlapping(frames: readonly LongFrame[], start: number, end: number): LongFrame[] {
  return frames.filter((frame) => frame.end > start && frame.start < end);
}

export function totals(frames: readonly LongFrame[]): LongFrameTotals {
  let blockingMs = 0;
  let styleLayoutMs = 0;
  let forcedStyleLayoutMs = 0;
  for (const frame of frames) {
    blockingMs += frame.blockingMs;
    styleLayoutMs += frame.styleLayoutMs;
    forcedStyleLayoutMs += frame.forcedStyleLayoutMs;
  }
  return { count: frames.length, blockingMs, styleLayoutMs, forcedStyleLayoutMs };
}
