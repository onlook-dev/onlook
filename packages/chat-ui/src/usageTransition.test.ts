import { describe, expect, it } from 'bun:test';
import { usageLimitRows, usageSurface, usageTransition, type UsageLimitRow, type UsageSurface, type UsageSurfaceEvent, type UsageTransition } from './usageTransition.js';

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
  it('ignores completion after cancellation and in the settled phase', () => {
    expect(usageTransition(settled, { type: 'finish', owner: 1 })).toBe(settled);
    const cancelled = usageTransition(changing, { type: 'cancel' });
    expect(usageTransition(cancelled, { type: 'finish', owner: 1 })).toBe(cancelled);
  });
});

describe('usage limit rows', () => {
  type Row = UsageLimitRow<{ id: string }>;
  const first: Row = { limit: { id: 'session' }, spaced: false };
  const second: Row = { limit: { id: 'weekly' }, spaced: true };
  const last: Row = { ...second, spaced: false };
  const both: UsageTransition<Row[]> = { phase: 'settled', current: [first, second], nextOwner: 1 };
  const remove = (state: UsageTransition<Row[]>, value: Row[]) =>
    usageTransition(state, { type: 'replace', value, reduced: false, retain: usageLimitRows });

  it('keeps the outgoing first row unspaced and targets zero padding for its successor', () => {
    expect(usageLimitRows(remove(both, [last]))).toEqual([{ ...first, exit: 'row' }, last]);
  });

  it('does not reopen an exiting tail when the last live row leaves', () => {
    const tailExiting = remove(both, [first]);
    expect(usageLimitRows(tailExiting)).toEqual([first, { ...second, exit: 'row' }]);
    const allExiting = remove(tailExiting, []);
    expect(usageLimitRows(allExiting)).toEqual([{ ...first, exit: 'section' }, { ...second, exit: 'row' }]);
    expect(usageLimitRows(usageTransition(allExiting, { type: 'finish', owner: 2 }))).toEqual([]);
  });

  it('does not restore padding to a former successor when it exits before settling', () => {
    expect(usageLimitRows(remove(remove(both, [last]), []))).toEqual([
      { ...first, exit: 'row' }, { ...last, exit: 'section' },
    ]);
  });
});

describe('usage surface transitions', () => {
  type Phase = UsageSurface['phase'];
  const phases: Phase[] = ['closed', 'hover', 'pinned'];
  const events = ['hover-open', 'hover-close', 'pin', 'dismiss'] as const satisfies UsageSurfaceEvent['type'][];
  const outcomes: Record<Phase, Phase[]> = {
    closed: ['hover', 'closed', 'pinned', 'closed'],
    hover: ['hover', 'closed', 'pinned', 'closed'],
    pinned: ['pinned', 'pinned', 'pinned', 'closed'],
  };
  for (const phase of phases) {
    for (const [index, type] of events.entries()) {
      it(`${phase} + ${type} becomes ${outcomes[phase][index]} without changing account`, () => {
        expect(usageSurface({ phase, account: 'first' }, { type })).toEqual({ phase: outcomes[phase][index], account: 'first' });
      });
    }
    it(`reconciles account changes without changing the ${phase} phase`, () => {
      let state: UsageSurface = { phase, account: 'first' };
      for (const account of ['second', null, undefined, 'first']) {
        state = usageSurface(state, { type: 'account-changed', account });
        expect(state).toEqual({ phase, account });
      }
    });
  }
  it('returns the same state if the account did not change', () => {
    const state: UsageSurface = { phase: 'pinned', account: null };
    expect(usageSurface(state, { type: 'account-changed', account: null })).toBe(state);
  });
});
