import { describe, expect, it } from 'bun:test';
import { longFrame, totals } from './loaf.js';

describe('long animation frames', () => {
  it('does not read script identities or compute script attribution', () => {
    const script = {
      get invoker() { throw new Error('script identities must not be read'); },
      get duration() { throw new Error('script attribution must not be computed'); },
      forcedStyleAndLayoutDuration: 12,
    };
    const frame = longFrame({ startTime: 0, duration: 100, scripts: [script] });
    expect(frame.forcedStyleLayoutMs).toBe(12);
    expect(totals([frame])).not.toHaveProperty('topScript');
  });

  it('retains frame blocking, style and forced-layout costs without script attribution', () => {
    const frames = [
      longFrame({
        startTime: 0,
        duration: 120,
        blockingDuration: 70,
        styleAndLayoutStart: 90,
        scripts: [
          { forcedStyleAndLayoutDuration: 12 },
          {},
        ],
      }),
      longFrame({ startTime: 200, duration: 60, scripts: [{}] }),
    ];
    expect(totals(frames)).toEqual({
      count: 2,
      blockingMs: 80,
      styleLayoutMs: 30,
      forcedStyleLayoutMs: 12,
    });
  });
});
