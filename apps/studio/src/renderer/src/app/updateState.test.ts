import { describe, expect, it } from 'bun:test';
import { IDLE_UPDATE_STATE, type UpdateState } from '@studio/events';
import { INITIAL_UPDATE_FEED, updateFeedAfter, type UpdateFeed } from './updateState.js';

const CHECKING: UpdateState = { status: 'checking', requested: true };
const UNSUPPORTED: UpdateState = { status: 'unsupported', message: 'Source builds do not update themselves.' };

const after = (feed: UpdateFeed, ...events: Array<{ kind: 'snapshot' | 'push'; state: UpdateState }>): UpdateFeed =>
  events.reduce(updateFeedAfter, feed);

describe('the renderer feed of main update state', () => {
  it('starts on idle, having heard nothing', () => {
    expect(INITIAL_UPDATE_FEED).toEqual({ origin: 'initial', state: IDLE_UPDATE_STATE });
  });

  it('takes the read answer while nothing has landed yet', () => {
    expect(after(INITIAL_UPDATE_FEED, { kind: 'snapshot', state: UNSUPPORTED }))
      .toEqual({ origin: 'snapshot', state: UNSUPPORTED });
  });

  it('drops a read that resolves after a push, which is already stale', () => {
    const feed = after(INITIAL_UPDATE_FEED, { kind: 'push', state: CHECKING }, { kind: 'snapshot', state: UNSUPPORTED });
    expect(feed).toEqual({ origin: 'pushed', state: CHECKING });
  });

  it('drops a second read answer, whatever it says', () => {
    const feed = after(INITIAL_UPDATE_FEED, { kind: 'snapshot', state: UNSUPPORTED }, { kind: 'snapshot', state: CHECKING });
    expect(feed).toEqual({ origin: 'snapshot', state: UNSUPPORTED });
  });

  it('takes every push, over the read answer and over an earlier push', () => {
    expect(after(INITIAL_UPDATE_FEED, { kind: 'snapshot', state: UNSUPPORTED }, { kind: 'push', state: CHECKING }))
      .toEqual({ origin: 'pushed', state: CHECKING });
    expect(after(INITIAL_UPDATE_FEED, { kind: 'push', state: CHECKING }, { kind: 'push', state: UNSUPPORTED }))
      .toEqual({ origin: 'pushed', state: UNSUPPORTED });
  });
});
