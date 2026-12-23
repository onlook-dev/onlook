import { describe, expect, it } from 'bun:test';
import { createPhaseClock } from './phase-clock.js';

const PHASES = ['idle', 'busy', 'held'] as const;

describe('createPhaseClock', () => {
  it('reports the elapsed time against the phase it opened in', () => {
    const clock = createPhaseClock(PHASES, 'idle', 1_000);
    expect(clock.totals(4_000)).toEqual({ idle: 3_000, busy: 0, held: 0 });
  });

  it('closes a phase at the instant the next one opens', () => {
    const clock = createPhaseClock(PHASES, 'idle', 0);
    clock.enter('busy', 500);
    expect(clock.totals(2_000)).toEqual({ idle: 500, busy: 1_500, held: 0 });
    expect(clock.totals(3_000)).toEqual({ idle: 500, busy: 2_500, held: 0 });
  });

  it('keeps the open phase running when it is entered again', () => {
    const clock = createPhaseClock(PHASES, 'busy', 0);
    clock.enter('busy', 400);
    clock.enter('busy', 900);
    expect(clock.totals(1_000)).toEqual({ idle: 0, busy: 1_000, held: 0 });
  });

  it('reads the same figures twice and changes nothing by reading', () => {
    const clock = createPhaseClock(PHASES, 'idle', 0);
    clock.enter('busy', 100);
    expect(clock.totals(900)).toEqual(clock.totals(900));
    expect(clock.totals(1_000)).toEqual({ idle: 100, busy: 900, held: 0 });
  });

  it('adds up every visit to a phase, not only its last', () => {
    const clock = createPhaseClock(PHASES, 'idle', 0);
    clock.enter('busy', 100);
    clock.enter('idle', 200);
    clock.enter('busy', 300);
    clock.enter('held', 450);
    expect(clock.totals(500)).toEqual({ idle: 200, busy: 250, held: 50 });
  });

  it('spreads the time between two readings across the phases that were open', () => {
    const clock = createPhaseClock(PHASES, 'idle', 0);
    const opened = clock.totals(1_000);
    clock.enter('busy', 1_400);
    clock.enter('held', 1_600);
    const closed = clock.totals(2_000);
    const spent = PHASES.reduce((total, phase) => total + (closed[phase] - opened[phase]), 0);
    expect(spent).toBe(1_000);
    expect(closed.busy - opened.busy).toBe(200);
    expect(closed.held - opened.held).toBe(400);
  });
});
