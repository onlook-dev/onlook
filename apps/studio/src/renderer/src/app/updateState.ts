import { useEffect, useState } from 'react';
import { IDLE_UPDATE_STATE, type UpdateState } from '@studio/events';
import { ignoreRefusal } from '../refusal.js';

/** The two bridge members that carry the update state; the chrome and a tab each have their own pair. */
export interface UpdateStateSource {
  updateStatus: () => Promise<UpdateState>;
  onUpdateState: (listener: (next: UpdateState) => void) => () => void;
}

export interface UpdateFeed {
  /** `initial` has heard nothing, `snapshot` holds the answer to the one read, `refused` is a read main rejected, `pushed` holds main's latest emission. */
  origin: 'initial' | 'snapshot' | 'refused' | 'pushed';
  state: UpdateState;
}

export const INITIAL_UPDATE_FEED: UpdateFeed = { origin: 'initial', state: IDLE_UPDATE_STATE };

export type UpdateFeedEvent = { kind: 'snapshot' | 'push'; state: UpdateState } | { kind: 'refusal' };

/** A push always wins, and the read lands only on a feed nothing else has: an answer or a refusal arriving after a push is already stale. A refused read falls back to idle, so the row offers the check main's own gate then decides on, rather than greying the command away for the life of the view (ONL-3185). */
export function updateFeedAfter(feed: UpdateFeed, event: UpdateFeedEvent): UpdateFeed {
  if (event.kind === 'push') return { origin: 'pushed', state: event.state };
  if (feed.origin !== 'initial') return feed;
  return event.kind === 'refusal' ? { origin: 'refused', state: IDLE_UPDATE_STATE } : { origin: 'snapshot', state: event.state };
}

/** Main's update state, for every surface that draws it: the pill and the two menus that carry an update row. `undefined` until main has answered, so a surface draws what it knows rather than guessing. `reach` is the bridge accessor, read inside the effect, so a component that renders without a bridge still renders; pass a module-level accessor, since an accessor written inline resubscribes on every render. */
export function useUpdateState(reach: () => UpdateStateSource, subsystem: string): UpdateState | undefined {
  const [feed, setFeed] = useState<UpdateFeed>(INITIAL_UPDATE_FEED);

  useEffect(() => {
    let isActive = true;
    const source = reach();
    const accept = (event: UpdateFeedEvent): void => {
      if (isActive) setFeed((current) => updateFeedAfter(current, event));
    };
    // Subscribed before the read is asked for, so no push can land in the gap.
    const unsubscribe = source.onUpdateState((state) => accept({ kind: 'push', state }));
    const refused = ignoreRefusal(subsystem, 'read the update state');
    source.updateStatus().then(
      (state) => accept({ kind: 'snapshot', state }),
      (error: unknown) => {
        refused(error);
        accept({ kind: 'refusal' });
      },
    );
    return () => {
      isActive = false;
      unsubscribe();
    };
  }, [reach, subsystem]);

  return feed.origin === 'initial' ? undefined : feed.state;
}
