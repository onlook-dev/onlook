import { describe, expect, it } from 'bun:test';
import { nextTabLimitRefusal, REFUSAL_AT_REST, type TabLimitRefusal } from './tabLimitRefusal.js';

function pressed(): TabLimitRefusal {
  return nextTabLimitRefusal(REFUSAL_AT_REST, { kind: 'press' });
}

describe('the phase the band\'s tab-limit refusal is in (ONL-3724)', () => {
  it('starts growing the view on a press, under a run of its own', () => {
    expect(pressed()).toEqual({ kind: 'growing', run: 1 });
  });

  it('shows the refusal once the view has grown for that run', () => {
    expect(nextTabLimitRefusal(pressed(), { kind: 'grown', run: 1 })).toEqual({ kind: 'shown', run: 1 });
  });

  it('ignores a grow that answers a run which has moved on', () => {
    const growing = pressed();
    expect(nextTabLimitRefusal(growing, { kind: 'grown', run: 0 })).toBe(growing);
  });

  it('lets a second press supersede the first, so only the later grow can show it', () => {
    const second = nextTabLimitRefusal(pressed(), { kind: 'press' });
    expect(second).toEqual({ kind: 'growing', run: 2 });
    expect(nextTabLimitRefusal(second, { kind: 'grown', run: 1 })).toBe(second);
    expect(nextTabLimitRefusal(second, { kind: 'grown', run: 2 })).toEqual({ kind: 'shown', run: 2 });
  });

  it('comes to rest when it is dismissed mid-grow, and that grow then shows nothing', () => {
    const dismissed = nextTabLimitRefusal(pressed(), { kind: 'dismiss' });
    expect(dismissed.kind).toBe('idle');
    expect(nextTabLimitRefusal(dismissed, { kind: 'grown', run: 1 })).toBe(dismissed);
  });

  it('comes to rest when the refusal on screen is dismissed', () => {
    const shown = nextTabLimitRefusal(pressed(), { kind: 'grown', run: 1 });
    expect(nextTabLimitRefusal(shown, { kind: 'dismiss' }).kind).toBe('idle');
  });

  it('leaves a refusal already on screen alone: the modal covers the + it would come from', () => {
    const shown = nextTabLimitRefusal(pressed(), { kind: 'grown', run: 1 });
    expect(nextTabLimitRefusal(shown, { kind: 'press' })).toBe(shown);
  });

  it('answers a dismissal with nothing to dismiss by staying put', () => {
    expect(nextTabLimitRefusal(REFUSAL_AT_REST, { kind: 'dismiss' })).toBe(REFUSAL_AT_REST);
  });
});
