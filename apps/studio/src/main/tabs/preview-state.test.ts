import { expect, it } from 'bun:test';
import { placePreview, PreviewNavigation, type Placement, type PlacementEvent } from './preview-state.js';

const events: PlacementEvent<string>[] = [{ kind: 'show' }, { kind: 'hide' }, { kind: 'attach' }, { kind: 'detach', window: 'other' }, { kind: 'dispose' }];
for (const [state, expected] of [
  [{ kind: 'tab', shown: false }, ['tab:true', 'tab:false', 'tab:false', 'window:other', 'disposed']],
  [{ kind: 'tab', shown: true }, ['tab:true', 'tab:false', 'tab:true', 'window:other', 'disposed']],
  [{ kind: 'window', window: 'current' }, ['window:current', 'window:current', 'tab:true', 'window:current', 'disposed']],
  [{ kind: 'disposed' }, ['disposed', 'disposed', 'disposed', 'disposed', 'disposed']],
] as const) {
  it(`defines every placement event in ${JSON.stringify(state)}`, () => {
    expect(events.map(event => {
      const next: Placement<string> = placePreview(state, event);
      return next.kind === 'tab' ? `tab:${String(next.shown)}` : next.kind === 'window' ? `window:${next.window}` : next.kind;
    })).toEqual([...expected]);
  });
}

for (const phase of ['ready', 'failed', 'loading', 'closed'] as const) {
  it(`owns navigation completion and cancellation in ${phase}`, () => {
    const navigation = new PreviewNavigation('https://example.com/');
    const first = navigation.begin('https://example.com/first');
    if (phase === 'ready' || phase === 'failed') navigation.finish(first, phase);
    if (phase === 'closed') navigation.close();
    const before = navigation.state;
    navigation.started('https://example.com/second');
    if (phase === 'closed') {
      navigation.redirected('https://example.com/redirect'); navigation.failed();
      expect(navigation.begin('https://example.com/third')).toBeUndefined();
      expect(navigation.state).toEqual(before);
    } else {
      const loading = navigation.state;
      navigation.started('https://example.com/second');
      expect(navigation.state).toBe(loading);
      navigation.redirected('https://example.com/redirect');
      expect(navigation.finish(first, 'failed')).toBe(false);
      expect(navigation.finish(loading.phase === 'loading' ? loading.run : undefined, 'ready')).toBe(true);
      expect(navigation.state).toEqual({ phase: 'ready', url: 'https://example.com/redirect' });
      navigation.failed();
      expect(navigation.state.phase).toBe('failed');
      const cancelled = navigation.begin('https://example.com/cancel');
      navigation.close();
      expect(navigation.finish(cancelled, 'ready')).toBe(false);
    }
    expect(navigation.finish(first, 'ready')).toBe(false);
  });
}
