import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'bun:test';
import { observeInteractiveSources, type InteractivePhase, type InteractiveSource } from './interactive.js';

class TestSource extends EventEmitter implements InteractiveSource {
  mainFrame = {};

  navigate({ isSameDocument = false, isMainFrame = true } = {}): void {
    this.emit('did-start-navigation', { isSameDocument, isMainFrame });
  }
}

function fixture(listener: (source: TestSource, phase: InteractivePhase) => void = () => {}) {
  const events = new EventEmitter();
  const saved = new Map<string, (source: TestSource, phase: InteractivePhase) => void>();
  const reports: [TestSource, InteractivePhase][] = [];
  const subscribe = (name: string, callback: (source: TestSource, phase: InteractivePhase) => void): (() => void) => {
    saved.set(name, callback);
    events.on(name, callback);
    return () => { events.off(name, callback); };
  };
  const stop = observeInteractiveSources<TestSource>({
    onInteractive: (callback) => subscribe('interactive', callback),
    onPresented: (callback) => subscribe('presented', callback),
  }, (source, phase) => {
    reports.push([source, phase]);
    listener(source, phase);
  });
  return {
    events, saved, reports, stop,
    interactive: (source: TestSource, phase: InteractivePhase = 'ready') => { events.emit('interactive', source, phase); },
    presented: (source: TestSource) => { events.emit('presented', source); },
  };
}

describe('interactive source observation', () => {
  it('caches inactive readiness and replays it when that Tab becomes active', () => {
    const loading = new TestSource();
    const home = new TestSource();
    let active = loading;
    const accepted: InteractivePhase[] = [];
    const watch = fixture((source, phase) => {
      if (source === active) accepted.push(phase);
    });

    watch.interactive(home);
    expect(watch.reports).toEqual([[home, 'ready']]);
    expect(accepted).toEqual([]);
    active = home;
    watch.presented(home);
    expect(accepted).toEqual(['ready']);
    expect(watch.reports).toEqual([[home, 'ready'], [home, 'ready']]);
    watch.stop();
  });

  it('ignores presented reports from untracked sources', () => {
    const source = new TestSource();
    const watch = fixture();
    watch.presented(source);
    expect(watch.reports).toEqual([]);
    expect(source.eventNames()).toEqual([]);
    watch.stop();
  });

  it('tracks an initial loading report without replaying readiness', () => {
    const source = new TestSource();
    const watch = fixture();
    watch.interactive(source, 'loading');
    watch.presented(source);
    expect(watch.reports).toEqual([[source, 'loading']]);
    expect(source.listenerCount('did-start-navigation')).toBe(1);
    expect(source.listenerCount('destroyed')).toBe(1);
    watch.interactive(source, 'ready');
    watch.presented(source);
    expect(watch.reports).toEqual([[source, 'loading'], [source, 'ready'], [source, 'ready']]);
    watch.stop();
  });

  it('invalidates cached readiness on explicit loading within the same native frame', () => {
    const source = new TestSource();
    const watch = fixture();
    watch.interactive(source);
    watch.interactive(source, 'loading');
    watch.presented(source);
    expect(watch.reports).toEqual([[source, 'ready'], [source, 'loading']]);
    watch.interactive(source);
    watch.presented(source);
    expect(watch.reports).toEqual([
      [source, 'ready'], [source, 'loading'], [source, 'ready'], [source, 'ready'],
    ]);
    expect(source.listenerCount('did-start-navigation')).toBe(1);
    expect(source.listenerCount('destroyed')).toBe(1);
    watch.stop();
  });

  it('captures the current native frame for loading and subsequent readiness', () => {
    const source = new TestSource();
    const watch = fixture();
    watch.interactive(source, 'ready');
    source.mainFrame = {};
    watch.interactive(source, 'loading');
    watch.presented(source);
    expect(watch.reports).toEqual([[source, 'ready'], [source, 'loading']]);
    watch.interactive(source, 'ready');
    watch.presented(source);
    expect(watch.reports).toEqual([
      [source, 'ready'], [source, 'loading'], [source, 'ready'], [source, 'ready'],
    ]);
    source.mainFrame = {};
    watch.presented(source);
    expect(watch.reports).toHaveLength(4);
    watch.stop();
  });

  it('preserves readiness across same-document and subframe navigation', () => {
    const source = new TestSource();
    const watch = fixture();
    watch.interactive(source);
    source.navigate({ isSameDocument: true });
    source.navigate({ isMainFrame: false });
    source.navigate({ isSameDocument: true, isMainFrame: false });
    watch.presented(source);
    expect(watch.reports).toEqual([[source, 'ready'], [source, 'ready']]);
    watch.stop();
  });

  it('publishes loading for a new main-frame document even before its owner changes', () => {
    const source = new TestSource();
    const watch = fixture();
    watch.interactive(source);
    source.navigate();
    watch.presented(source);
    expect(watch.reports).toEqual([[source, 'ready'], [source, 'loading']]);
    source.mainFrame = {};
    watch.presented(source);
    expect(watch.reports).toHaveLength(2);
    watch.interactive(source);
    watch.presented(source);
    expect(watch.reports).toEqual([
      [source, 'ready'], [source, 'loading'], [source, 'ready'], [source, 'ready'],
    ]);
    watch.stop();
  });

  it('cannot replay a ready report owned by a previous native main frame', () => {
    const source = new TestSource();
    const watch = fixture();
    watch.interactive(source);
    source.mainFrame = {};
    watch.presented(source);
    expect(watch.reports).toEqual([[source, 'ready']]);
    watch.interactive(source);
    watch.presented(source);
    expect(watch.reports).toEqual([[source, 'ready'], [source, 'ready'], [source, 'ready']]);
    watch.stop();
  });

  it('forgets destroyed sources and removes only its own listeners', () => {
    const source = new TestSource();
    const other = new TestSource();
    const watch = fixture();
    const unrelated = (): void => {};
    source.on('did-start-navigation', unrelated);
    source.on('destroyed', unrelated);
    watch.interactive(source);
    watch.interactive(other);
    const savedNavigation = source.listeners('did-start-navigation')[1]!;
    source.emit('destroyed');
    watch.presented(source);
    savedNavigation({ isSameDocument: false, isMainFrame: true });
    expect(watch.reports).toEqual([[source, 'ready'], [other, 'ready']]);
    expect(source.listeners('did-start-navigation')).toEqual([unrelated]);
    expect(source.listeners('destroyed')).toEqual([unrelated]);
    watch.presented(other);
    expect(watch.reports).toHaveLength(3);
    watch.stop();
  });

  it('removes every subscription and ignores callbacks saved before unsubscribe', () => {
    const first = new TestSource();
    const second = new TestSource();
    const untracked = new TestSource();
    const watch = fixture();
    watch.interactive(first);
    watch.interactive(second);
    const savedNavigation = first.listeners('did-start-navigation')[0]!;
    const savedDestroyed = first.listeners('destroyed')[0]!;
    watch.stop();
    watch.stop();
    expect(watch.events.eventNames()).toEqual([]);
    expect(first.eventNames()).toEqual([]);
    expect(second.eventNames()).toEqual([]);

    for (const callback of watch.saved.values()) {
      callback(first, 'loading');
      callback(first, 'ready');
      callback(untracked, 'loading');
      callback(untracked, 'ready');
    }
    savedNavigation({ isSameDocument: false, isMainFrame: true });
    savedDestroyed();
    expect(watch.reports).toEqual([[first, 'ready'], [second, 'ready']]);
    expect(first.eventNames()).toEqual([]);
    expect(untracked.eventNames()).toEqual([]);

    const next = fixture();
    next.presented(first);
    expect(next.reports).toEqual([]);
    next.interactive(first);
    savedNavigation({ isSameDocument: false, isMainFrame: true });
    savedDestroyed();
    next.presented(first);
    expect(next.reports).toEqual([[first, 'ready'], [first, 'ready']]);
    next.stop();
  });
});
