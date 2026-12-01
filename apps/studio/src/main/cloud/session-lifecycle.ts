import type { StudioIdentity } from '@studio/events';

type Session = { phase: 'signed-out' | 'ended' | 'disposed'; version: number }
  | { phase: 'signed-in'; version: number; subject: string | undefined };

export function createSessionLifecycle(setSession: (signedIn: boolean) => void) {
  let state: Session = { phase: 'signed-out', version: 0 };

  function leave(phase: 'signed-out' | 'ended' | 'disposed'): void {
    if (state.phase === 'disposed') return;
    const previous = state;
    state = { phase, version: previous.version + 1 };
    if (previous.phase === 'signed-in' && phase !== 'disposed') setSession(false);
  }

  function enter(subject: string | undefined): void {
    const previous = state;
    if (previous.phase === 'signed-in') {
      if (previous.subject !== undefined && subject !== undefined && previous.subject !== subject) {
        leave('signed-out');
      } else {
        state = { ...previous, subject: subject ?? previous.subject };
        return;
      }
    }
    state = { phase: 'signed-in', version: state.version + 1, subject };
    setSession(true);
  }

  return {
    owner: () => state.version,
    current: (owner: number) => state.phase !== 'disposed' && state.version === owner,
    signedIn: () => state.phase === 'signed-in',
    ended: () => state.phase === 'ended',
    reportSession(available: boolean, identity: StudioIdentity | null): void {
      if (state.phase === 'disposed' || state.phase === 'ended') return;
      if (available) enter(identity?.source === 'provider' ? identity.subject : undefined);
      else if (state.phase !== 'signed-out') leave('signed-out');
    },
    reportIdentity(identity: StudioIdentity, available: boolean): boolean {
      if (state.phase === 'disposed') return false;
      const previous = state;
      if (identity.source === 'provider' && available) enter(identity.subject);
      else leave('signed-out');
      return state.version !== previous.version;
    },
    signOut: () => leave('signed-out'),
    end: () => leave('ended'),
    dispose: () => leave('disposed'),
  };
}
