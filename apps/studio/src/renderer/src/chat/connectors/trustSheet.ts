export type TrustSheet =
  | { phase: 'closed'; answered?: string }
  | { phase: 'open'; fingerprint: string }
  | { phase: 'sending'; fingerprint: string; trusted: boolean };

export type TrustSheetEvent =
  | { type: 'ask'; fingerprint: string }
  | { type: 'decide'; trusted: boolean }
  | { type: 'answered'; accepted: boolean };

/** One answer is in flight at a time, and it belongs to the version of the file the sheet showed. */
export function trustSheetTransition(state: TrustSheet, event: TrustSheetEvent): TrustSheet {
  switch (event.type) {
    case 'ask':
      return state.phase === 'sending' ? state : { phase: 'open', fingerprint: event.fingerprint };
    case 'decide':
      return state.phase === 'open' ? { phase: 'sending', fingerprint: state.fingerprint, trusted: event.trusted } : state;
    case 'answered':
      if (state.phase !== 'sending') return state;
      // The answered version is held: the sheet must not ask again in the frames before the answer reaches the inventory.
      return event.accepted ? { phase: 'closed', answered: state.fingerprint } : { phase: 'open', fingerprint: state.fingerprint };
  }
}

/** Undecided tools ask on their own; a decided project asks again only when the person reopens the sheet. */
export function isTrustSheetOpen(state: TrustSheet, trust: { fingerprint: string; decided: boolean } | undefined): boolean {
  if (trust === undefined) return false;
  if (state.phase !== 'closed') return state.fingerprint === trust.fingerprint;
  return !trust.decided && state.answered !== trust.fingerprint;
}
