import { hasAccountRecord, hasOnlookSession } from '../cloud/access.js';
import { readOnboardingState } from './state.js';

/**
 * Signed in, with an account record, and past the agent choice. Nothing agent-related runs for a launch
 * that has not reached here, and a forced first run never reports onboarded, so it reaches nothing (ONL-3438).
 */
export function hasReachedProduct(): boolean {
  return hasOnlookSession() && hasAccountRecord() && readOnboardingState().hasOnboarded;
}

export type SetupState = 'ready' | 'not-set-up' | 'signed-out' | 'session-pending';

/** `session-pending` is a set-up app whose session is not signed in: every launch until the window shows and the session is read (ONL-3671). */
export function setupState(
  hasOnboarded: boolean = readOnboardingState().hasOnboarded,
  hasRecord: boolean = hasAccountRecord(),
  hasSession: boolean = hasOnlookSession(),
): SetupState {
  if (!hasOnboarded) return 'not-set-up';
  if (!hasRecord) return 'signed-out';
  return hasSession ? 'ready' : 'session-pending';
}
