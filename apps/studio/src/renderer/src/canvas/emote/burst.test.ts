import { describe, expect, it } from 'bun:test';
import { AGENT_FEELINGS } from '@studio/events';
import { burstLength, particleAt, planBurst } from './burst.js';
import { FEELINGS } from './feelings.js';

describe('an emote burst', () => {
  it('is gone, every emoji faded out, once its length has passed', () => {
    for (const feeling of AGENT_FEELINGS) {
      const particles = planBurst(FEELINGS[feeling], 7, false);
      const end = burstLength(particles);
      expect({ feeling, left: particles.filter((p) => particleAt(p, end + 1) !== null).length }).toEqual({ feeling, left: 0 });
      expect({ feeling, lastOpacity: Math.max(...particles.map((p) => particleAt(p, p.spawn + p.life)?.opacity ?? 0)) }).toEqual({ feeling, lastOpacity: 0 });
    }
  });

  it('with reduced motion is one emoji that fades in place, never rising, drifting, popping or playing its own animation', () => {
    const [still, ...rest] = planBurst(FEELINGS.love, 7, true);
    expect(rest).toEqual([]);
    const frames = [0, 300, 1_000, 2_000].map((ms) => particleAt(still!, ms)).filter((frame) => frame !== null);
    expect(frames).toHaveLength(4);
    expect(new Set(frames.map((frame) => `${String(frame.x)},${String(frame.y)},${String(frame.scale)},${String(frame.rotate)},${String(frame.sprite)}`)).size).toBe(1);
  });

  it('plays each moving emoji’s own animation as it floats', () => {
    const [lead] = planBurst(FEELINGS.love, 7, false);
    expect(particleAt(lead!, 1_000)!.sprite).not.toBe(particleAt(lead!, 300)!.sprite);
  });
});
