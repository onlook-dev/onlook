import { useEffect, useState } from 'react';
import { IDLE_UPDATE_STATE, type UpdateState } from '@studio/events';
import { ignoreRefusal } from '../refusal.js';

/** The two bridge members that carry the update state; the chrome and a tab each have their own pair. */
export interface UpdateStateSource {
  updateStatus: () => Promise<UpdateState>;
  onUpdateState: (listener: (next: UpdateState) => void) => () => void;
}

export interface UpdateFeed {
  /** `initial` has heard nothing, `snapshot` holds the answer to the one read, `pushed` holds main's latest emission. */
  origin: 'initial' | 'snapshot' | 'pushed';
  state: UpdateState;
}

export const INITIAL_UPDATE_FEED: UpdateFeed = { origin: 'initial', state: IDLE_UPDATE_STATE };

export type UpdateFeedEvent = { kind: 'snapshot' | 'push'; state: UpdateState };

/** A push always wins; the snapshot answers only a feed nothing has landed on yet, because a read that resolves after a push is already stale. */
export function updateFeedAfter(feed: UpdateFeed, event: UpdateFeedEvent): UpdateFeed {
  if (event.kind === 'push') return { origin: 'pushed', state: event.state };
  return feed.origin === 'initial' ? { origin: 'snapshot', state: event.state } : feed;
}

/** Main's update state, for every surface that draws it: the pill and the two menus that carry an update row. `reach` is the bridge accessor, read inside the effect, so a component that renders without a bridge still renders. */
export function useUpdateState(reach: () => UpdateStateSource, subsystem: string): UpdateState {
  const [feed, setFeed] = useState<UpdateFeed>(INITIAL_UPDATE_FEED);

  useEffect(() => {
    let isActive = true;
    const source = reach();
    const accept = (event: UpdateFeedEvent): void => {
      if (isActive) setFeed((current) => updateFeedAfter(current, event));
    };
    // Subscribed before the read is asked for, so no push can land in the gap.
    const unsubscribe = source.onUpdateState((state) => accept({ kind: 'push', state }));
    source.updateStatus().then((state) => accept({ kind: 'snapshot', state }), ignoreRefusal(subsystem, 'read the update state'));
    return () => {
      isActive = false;
      unsubscribe();
    };
  }, [reach, subsystem]);

  return feed.state;
}
