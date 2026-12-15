import { type ClaudeSetupDetail, type ClaudeSetupStatus, claudeDetailNeedsSignIn, type CodexSetupStatus, type HarnessId, type LaunchCheckQueue, NO_LAUNCH_CHECK_QUEUED } from '@studio/events';

export type Readiness = 'ready' | 'not-installed' | 'not-signed-in' | 'sign-in-incomplete' | 'needs-attention' | 'checking';

export const READINESS = [
  'ready',
  'not-installed',
  'not-signed-in',
  'sign-in-incomplete',
  'needs-attention',
  'checking',
] as const satisfies readonly Readiness[];

/** A status the union does not name is in flight, never ready. */
function unknownStatus(_status: never): Readiness {
  return 'checking';
}

export function claudeReadiness(status: ClaudeSetupStatus, detail?: ClaudeSetupDetail): Readiness {
  switch (status) {
    // Nothing confirmed, and a stopped check can land here with no detection behind it, so the control stays offered (ONL-2496).
    case 'idle':
      return 'needs-attention';
    case 'checking':
    case 'verifying':
      return 'checking';
    case 'signing-in':
    case 'awaiting-code':
      return 'sign-in-incomplete';
    case 'signed-out':
      return 'not-signed-in';
    // A turn that failed is a Claude the user has to act on, never a missing install; only the auth family is a sign-in (ONL-2496).
    case 'verification-failed':
      return claudeDetailNeedsSignIn(detail) ? 'not-signed-in' : 'needs-attention';
    case 'signed-in':
      return 'ready';
    case 'failed':
      return 'not-installed';
    default:
      return unknownStatus(status);
  }
}

export function codexReadiness(status: CodexSetupStatus): Readiness {
  switch (status) {
    case 'checking':
    case 'downloading':
    case 'validating':
    case 'signing-in':
      return 'checking';
    case 'signed-out':
      return 'not-signed-in';
    case 'ready':
      return 'ready';
    // `idle` is nothing confirmed: not-installed, so Set up stays offered on the machine that needs it.
    case 'idle':
    case 'unsupported':
    case 'broken':
    case 'outdated':
    case 'failed':
      return 'not-installed';
    default:
      return unknownStatus(status);
  }
}

export function readinessByHarness(
  claude: ClaudeSetupStatus,
  codex: CodexSetupStatus,
  claudeDetail?: ClaudeSetupDetail,
  queued: LaunchCheckQueue = NO_LAUNCH_CHECK_QUEUED,
): Record<HarnessId, Readiness> {
  // `idle` before the launch check reaches an agent is nothing looked at yet, not a verdict (ONL-3676).
  return {
    claude: claude === 'idle' && queued.claude ? 'checking' : claudeReadiness(claude, claudeDetail),
    codex: codex === 'idle' && queued.codex ? 'checking' : codexReadiness(codex),
  };
}

export interface AgentSetupFacts {
  claude: { status: ClaudeSetupStatus; detail?: ClaudeSetupDetail };
  codex: { status: CodexSetupStatus };
  launchQueue: LaunchCheckQueue;
}

export function settingsReadiness({ claude, codex, launchQueue }: AgentSetupFacts): Record<HarnessId, Readiness> {
  return readinessByHarness(claude.status, codex.status, claude.detail, launchQueue);
}

export function offersSetUp(readiness: Readiness): boolean {
  return readiness === 'not-installed' || readiness === 'not-signed-in' || readiness === 'sign-in-incomplete' || readiness === 'needs-attention';
}
