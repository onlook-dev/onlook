import type { AgentFeeling } from '@studio/events';

type Range = readonly [number, number];

export interface Feeling {
  /** Noto animated emoji codepoint; its Lottie is emoji/<codepoint>.json. */
  codepoint: string;
  count: number;
  /** ms between spawns, and how far each wanders off that beat. */
  beat: number;
  beatJitter: number;
  /** ms each emoji lives. */
  life: Range;
  /** Screen px each rises at its highest. */
  rise: Range;
  /** Screen px of sideways drift, negative left; the lead keeps its own lane so its name tag stays clear. */
  fan: Range;
  leadFan: number;
  /** Screen px of side-to-side sway, and its period in ms. */
  sway: Range;
  swayMs: Range;
  size: { lead: number; rest: Range };
  /** Share of each life spent fading out. */
  fadeShare: number;
}

const FLOAT = {
  beatJitter: 25,
  rise: [160, 205],
  fan: [-20, 72],
  leadFan: -22,
  sway: [5, 12],
  swayMs: [1100, 1500],
  size: { lead: 34, rest: [22, 30] },
  fadeShare: 0.35,
} as const;

export const FEELINGS: Record<AgentFeeling, Feeling> = {
  love: { ...FLOAT, codepoint: '1f60d', count: 10, beat: 85, life: [2400, 2900] },
  thinking: { ...FLOAT, codepoint: '1f914', count: 7, beat: 130, life: [2600, 3100], rise: [140, 180] },
  underwhelmed: { ...FLOAT, codepoint: '1f610', count: 6, beat: 140, life: [2500, 3000], rise: [130, 170] },
  applause: { ...FLOAT, codepoint: '1f44f', count: 10, beat: 75, life: [2300, 2800] },
  celebrate: { ...FLOAT, codepoint: '1f389', count: 12, beat: 60, life: [2400, 2900], fan: [-36, 88] },
};
