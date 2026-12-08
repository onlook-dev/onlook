import { describe, expect, it } from 'bun:test';
import { usageSurface, usageTransition, type UsageSurface, type UsageSurfaceEvent, type UsageTransition } from './usageTransition.js';

const settled: UsageTransition = { phase: 'settled', current: '40%', nextOwner: 1 };
const changing = usageTransition(settled, { type: 'replace', value: '78%', reduced: false });

describe('usage text transitions', () => {
  it('starts with an owned transition and preserves the previous reading', () => {
    expect(changing).toEqual({ phase: 'changing', current: '78%', previous: '40%', owner: 1, nextOwner: 2 });
  });
  for (const state of [settled, changing]) {
    it(`does not restart unchanged content in ${state.phase}`, () => {
      expect(usageTransition(state, { type: 'replace', value: state.current, reduced: false })).toBe(state);
    });
    it(`cuts directly to the replacement in reduced motion from ${state.phase}`, () => {
      expect(usageTransition(state, { type: 'replace', value: '92%', reduced: true })).toEqual({ phase: 'settled', current: '92%', nextOwner: state.nextOwner + 1 });
    });
    it(`can cancel from ${state.phase}`, () => {
      expect(usageTransition(state, { type: 'cancel' })).toEqual({ phase: 'settled', current: state.current, nextOwner: state.nextOwner });
    });
    it(`can enable reduced motion without changing the reading from ${state.phase}`, () => {
      expect(usageTransition(state, { type: 'replace', value: state.current, reduced: true })).toEqual({ phase: 'settled', current: state.current, nextOwner: state.nextOwner });
    });
  }
  it('finishes only the current owner', () => {
    const interrupted = usageTransition(changing, { type: 'replace', value: '92%', reduced: false });
    expect(interrupted).toEqual({ phase: 'changing', current: '92%', previous: '78%', owner: 2, nextOwner: 3 });
    expect(usageTransition(interrupted, { type: 'finish', owner: 1 })).toBe(interrupted);
    expect(usageTransition(interrupted, { type: 'finish', owner: 2 })).toEqual({ phase: 'settled', current: '92%', nextOwner: 3 });
  });
  it('revises row values without replacing the active size transition owner', () => {
    const state = usageTransition({ phase: 'settled', current: ['session'], nextOwner: 1 } as UsageTransition<string[]>, { type: 'replace', value: ['session', 'weekly'], reduced: false });
    expect(usageTransition(state, { type: 'revise', value: ['session', 'weekly-updated'] })).toEqual({ ...state, current: ['session', 'weekly-updated'] });
  });
  it('ignores completion after cancellation and in the settled phase', () => {
    expect(usageTransition(settled, { type: 'finish', owner: 1 })).toBe(settled);
    const cancelled = usageTransition(changing, { type: 'cancel' });
    expect(usageTransition(cancelled, { type: 'finish', owner: 1 })).toBe(cancelled);
  });
});

describe('usage surface transitions', () => {
  const states: UsageSurface[] = ['closed', 'hover', 'pinned'];
  const events: UsageSurfaceEvent[] = ['hover-open', 'hover-close', 'pin', 'dismiss'];
  const outcomes: Record<UsageSurface, UsageSurface[]> = {
    closed: ['hover', 'closed', 'pinned', 'closed'],
    hover: ['hover', 'closed', 'pinned', 'closed'],
    pinned: ['pinned', 'pinned', 'pinned', 'closed'],
  };
  for (const state of states) {
    for (const [index, event] of events.entries()) {
      it(`${state} + ${event} becomes ${outcomes[state][index]}`, () => {
        expect(usageSurface(state, event)).toBe(outcomes[state][index]);
      });
    }
  }
});
