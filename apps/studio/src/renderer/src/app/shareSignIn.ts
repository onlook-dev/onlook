import { createContext } from 'react';
import type { OnlookActionResult, OnlookSignInMethod } from '@studio/events';

export interface ShareSignInAttempt {
  signIn(method: OnlookSignInMethod): Promise<OnlookActionResult>;
  cancel(): void;
}

export const ShareSignIn = createContext<((attempt: ShareSignInAttempt) => () => void) | null>(null);
