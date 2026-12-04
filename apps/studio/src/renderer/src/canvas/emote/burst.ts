import type { Feeling } from './feelings.js';

type Point = { x: number; y: number };

/** Where an emoji's centre starts from the burst's origin, in screen px: just above it, so it rises out of the cursor's hand. */
const ORIGIN = { x: 9, y: -12 };
const POP_MS = 260;
const FADE_IN_MS = 100;
const STILL_FADE_MS = 400;

export interface Particle {
  spawn: number;
  life: number;
  size: number;
  rise: number;
  fan: number;
  sway: number;
  swayMs: number;
  phase: number;
  jitter: Point;
  fadeShare: number;
  /** Where the Lottie starts in its own loop, 0..1. */
  loopAt: number;
  isStill: boolean;
}

export interface ParticleFrame {
  /** Offset from the burst's origin, screen px. */
  x: number;
  y: number;
  scale: number;
  rotate: number;
  opacity: number;
  /** Seconds into the emoji's own animation. */
  sprite: number;
}

function rand(seed: number, k: number): number {
  const v = Math.sin(seed * 127.1 + k * 311.7) * 43758.5453;
  return v - Math.floor(v);
}

const lerp = (range: readonly [number, number], u: number): number => range[0] + (range[1] - range[0]) * u;

/** One emoji per count, the first the lead that carries the name tag; reduced motion keeps only the lead, still. */
export function planBurst(feeling: Feeling, seed: number, isReduced: boolean): Particle[] {
  const count = isReduced ? 1 : feeling.count;
  return Array.from({ length: count }, (_, index) => {
    const r = (k: number): number => rand(seed + index * 17, k);
    const lead = index === 0;
    return {
      spawn: lead ? 0 : index * feeling.beat + (r(1) * 2 - 1) * feeling.beatJitter,
      life: lead ? feeling.life[1] : lerp(feeling.life, r(2)),
      size: lead ? feeling.size.lead : lerp(feeling.size.rest, r(3)),
      rise: isReduced ? 0 : lead ? lerp(feeling.rise, 0.5) : lerp(feeling.rise, r(4)),
      fan: isReduced ? 0 : lead ? feeling.leadFan : lerp(feeling.fan, (((index * 3) % (count - 1)) + r(5)) / (count - 1)),
      sway: isReduced ? 0 : lead ? feeling.sway[0] : lerp(feeling.sway, r(6)),
      swayMs: lerp(feeling.swayMs, r(7)),
      phase: r(8) * Math.PI * 2,
      jitter: lead || isReduced ? { x: 0, y: 0 } : { x: (r(9) * 2 - 1) * 8, y: (r(10) * 2 - 1) * 4 },
      fadeShare: feeling.fadeShare,
      loopAt: r(11),
      isStill: isReduced,
    };
  });
}

function backOut(u: number): number {
  const c = 1.9;
  const v = u - 1;
  return 1 + (c + 1) * v * v * v + c * v * v;
}

/** One emoji `ms` after its burst began; null before it spawns and after it has gone. */
export function particleAt(p: Particle, ms: number): ParticleFrame | null {
  const age = ms - p.spawn;
  if (age < 0 || age > p.life) return null;
  const u = age / p.life;
  if (p.isStill) {
    const opacity = Math.min(1, age / STILL_FADE_MS, (p.life - age) / STILL_FADE_MS);
    return { x: ORIGIN.x, y: ORIGIN.y, scale: 1, rotate: 0, opacity, sprite: 0 };
  }
  const lift = 1 - (1 - u) ** 2.2;
  const grow = Math.min(1, u * 3);
  const w = (2 * Math.PI * age) / p.swayMs + p.phase;
  const swayX = p.sway * grow * Math.sin(w);
  const swayV = p.sway * grow * Math.cos(w);
  const pop = age < POP_MS ? 0.5 + 0.5 * backOut(age / POP_MS) : 1;
  const fadeStart = 1 - p.fadeShare;
  const fadeOut = u < fadeStart ? 1 : 1 - ((u - fadeStart) / p.fadeShare) ** 1.6;
  return {
    x: ORIGIN.x + p.jitter.x + p.fan * lift + swayX,
    y: ORIGIN.y + p.jitter.y - p.rise * lift,
    scale: pop * (1 - 0.1 * u),
    rotate: Math.max(-10, Math.min(10, swayV * 0.9)),
    opacity: Math.min(1, age / FADE_IN_MS) * fadeOut,
    sprite: p.loopAt * 3 + age / 1_000,
  };
}

export function burstLength(particles: Particle[]): number {
  return Math.max(...particles.map((p) => p.spawn + p.life));
}
