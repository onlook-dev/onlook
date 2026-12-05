import { describe, expect, it } from 'bun:test';
import type { WebContentsView } from 'electron';
import { frameFor, ViewFrame, type FrameEvent } from './view-frame.js';

describe('a view owns its frame', () => {
  const phases = {
    loading: [],
    ready: ['ready'],
    drawn: ['drawn'],
    stale: ['drawn', 'resized'],
    failed: ['failed'],
  } satisfies Record<string, FrameEvent[]>;
  const events: FrameEvent[] = ['ready', 'navigated', 'drawn', 'resized', 'failed', 'recovered'];
  const outcomes = {
    loading: ['loading', 'loading', 'drawn', 'loading', 'failed', 'loading'],
    ready: ['loading', 'loading', 'drawn', 'loading', 'failed', 'loading'],
    drawn: ['drawn', 'drawn', 'drawn', 'stale', 'drawn', 'drawn'],
    stale: ['stale', 'stale', 'drawn', 'stale', 'failed', 'stale'],
    failed: ['failed', 'failed', 'drawn', 'failed', 'failed', 'loading'],
  } as const;

  for (const [phase, setup] of Object.entries(phases)) {
    for (const [index, event] of events.entries()) {
      it(`${event} from ${phase} is total`, () => {
        const frame = new ViewFrame();
        for (const step of setup) frame.dispatch(step);
        frame.dispatch(event);
        expect(frame.state.kind).toBe(outcomes[phase as keyof typeof phases][index]);
      });
    }
  }

  it('shares one frame across Tab identities, not across views', () => {
    const view = {} as WebContentsView;
    const original = { id: 'old', view };
    const rekeyed = { ...original, id: 'new' };
    frameFor(original.view).dispatch('drawn');
    expect(frameFor(rekeyed.view)).toBe(frameFor(original.view));
    expect(frameFor({} as WebContentsView).drawable).toBe(false);
  });

  it('cannot fail a drawn frame until a resize makes it stale', () => {
    const frame = new ViewFrame();
    frame.dispatch('drawn');
    frame.dispatch('failed');
    expect(frame.failed).toBe(false);
    expect(frame.drawable).toBe(true);
    frame.dispatch('resized');
    expect(frame.drawable).toBe(false);
    frame.dispatch('failed');
    expect(frame.failed).toBe(true);
    frame.dispatch('recovered');
    expect(frame.state).toEqual({ kind: 'stale' });
  });

  it('keeps readiness with a failed loading frame and resets it on navigation', () => {
    const frame = new ViewFrame();
    frame.dispatch('ready');
    frame.dispatch('failed');
    expect(frame.ready).toBe(true);
    frame.dispatch('navigated');
    expect(frame.ready).toBe(false);
    frame.dispatch('drawn');
    expect(frame.failed).toBe(false);
    expect(frame.drawable).toBe(true);
  });
});
