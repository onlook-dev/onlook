import { createKeyedQueue } from '../lib/keyed-queue.js';

export interface TabIdleDeps {
  canSleep(): boolean;
  frames(discarded: boolean): Promise<void>;
  lifecycle(state: 'frozen' | 'active'): Promise<void>;
  fallback(error: unknown): void;
}

type IdleOwner = { kind: 'sleep' | 'wake' };
type IdlePhase = 'ready' | 'discarding' | 'discarded' | 'freezing' | 'frozen' | 'thawing' | 'remounting' | 'awake' | 'retired';

const PHASE_AFTER = {
  discardFrames: 'discarding',
  framesDiscarded: 'discarded',
  freeze: 'freezing',
  frozen: 'frozen',
  thaw: 'thawing',
  active: 'discarded',
  remountFrames: 'remounting',
  framesRemounted: 'awake',
  retire: 'retired',
} as const;

export function createTabIdle(deps: TabIdleDeps) {
  const state: { owner: IdleOwner; phase: IdlePhase } = { owner: { kind: 'sleep' }, phase: 'ready' };
  const queue = createKeyedQueue<'idle'>();

  const transition = (event: keyof typeof PHASE_AFTER): void => {
    state.phase = PHASE_AFTER[event];
  };

  const ownsSleep = (owner: IdleOwner): boolean =>
    state.owner === owner && owner.kind === 'sleep' && state.phase !== 'retired' && deps.canSleep();

  const thaw = async (): Promise<void> => {
    transition('thaw');
    await deps.lifecycle('active');
    transition('active');
  };

  const awake = async (): Promise<void> => {
    if (state.phase === 'retired') return;
    if (state.phase === 'frozen' || state.phase === 'thawing') await thaw();
    if (state.phase === 'discarding' || state.phase === 'discarded' || state.phase === 'remounting') {
      transition('remountFrames');
      await deps.frames(false);
      transition('framesRemounted');
    }
  };

  return {
    sleep(): Promise<void> {
      const owner = state.owner;
      return queue.run('idle', async () => {
        if (!ownsSleep(owner) || state.phase !== 'ready') return;
        try {
          transition('discardFrames');
          await deps.frames(true);
          transition('framesDiscarded');
          if (!ownsSleep(owner)) { await awake(); return; }
          transition('freeze');
          await deps.lifecycle('frozen');
          transition('frozen');
          if (!ownsSleep(owner)) await awake();
        } catch (error) {
          if (ownsSleep(owner)) {
            transition('retire');
            deps.fallback(error);
          } else {
            await thaw();
            await awake();
          }
        }
      });
    },
    wake(): Promise<void> {
      state.owner = { kind: 'wake' };
      return queue.run('idle', awake);
    },
    isFrozen: (): boolean => state.phase === 'freezing' || state.phase === 'frozen',
  };
}
