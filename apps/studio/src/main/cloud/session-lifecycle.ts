import { verifiedSubject, type StudioIdentity } from '@studio/events';

type Session = { phase: 'signed-out' | 'ended' | 'disposed'; version: number }
  | { phase: 'signed-in'; version: number; subject: string | undefined };

interface SessionDeps {
  setSession(signedIn: boolean): void;
  /** The account the server last named, which identifies the session when no record of it does (ONL-3411). */
  namedSubject(): string | undefined;
}

export function createSessionLifecycle({ setSession, namedSubject }: SessionDeps) {
  let state: Session = { phase: 'signed-out', version: 0 };

  function leave(phase: 'signed-out' | 'ended' | 'disposed'): void {
    if (state.phase === 'disposed') return;
    const previous = state;
    state = { phase, version: previous.version + 1 };
    if (previous.phase === 'signed-in' && phase !== 'disposed') setSession(false);
  }

  function start(subject: string | undefined): void {
    state = { phase: 'signed-in', version: state.version + 1, subject };
    setSession(true);
  }

  /** A token report names no account, so it never replaces a live session; it only fills in a subject not yet learned (ONL-3411). */
  function refresh(subject: string | undefined): void {
    if (state.phase !== 'signed-in') start(subject);
    else if (state.subject === undefined && subject !== undefined) state = { ...state, subject };
  }

  function claim(subject: string | undefined): void {
    if (state.phase === 'signed-in') {
      // The server's answer outranks the stored record, which it may already have contradicted (ONL-2882).
      const known = namedSubject() ?? state.subject;
      // Only an identity that provably names this account keeps the session; any other replaces it (ONL-3411).
      if (known !== undefined && known === subject) {
        if (state.subject === undefined) state = { ...state, subject };
        return;
      }
      leave('signed-out');
    }
    start(subject);
  }

  return {
    owner: () => state.version,
    current: (owner: number) => state.phase !== 'disposed' && state.version === owner,
    signedIn: () => state.phase === 'signed-in',
    ended: () => state.phase === 'ended',
    disposed: () => state.phase === 'disposed',
    reportSession(available: boolean, identity: StudioIdentity | null): void {
      if (state.phase === 'disposed' || state.phase === 'ended') return;
      if (available) refresh(verifiedSubject(identity));
      else if (state.phase !== 'signed-out') leave('signed-out');
    },
    reportIdentity(identity: StudioIdentity, available: boolean): boolean {
      if (state.phase === 'disposed') return false;
      const previous = state;
      if (identity.source === 'provider' && available) claim(identity.subject);
      else leave('signed-out');
      return state.version !== previous.version;
    },
    signOut: () => leave('signed-out'),
    end: () => leave('ended'),
    dispose: () => leave('disposed'),
  };
}
