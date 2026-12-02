import { hasAccountRecord, hasOnlookSession } from '../cloud/access.js';
import { readOnboardingState } from './state.js';

/**
 * Signed in, with an account record, and past the agent choice. Nothing agent-related runs for a launch
 * that has not reached here, and a forced first run never reports onboarded, so it reaches nothing (ONL-3438).
 */
export function hasReachedProduct(): boolean {
  return hasOnlookSession() && hasAccountRecord() && readOnboardingState().hasOnboarded;
}
