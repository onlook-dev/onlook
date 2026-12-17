import type { StartHold } from '@studio/events';
import type { StringKey } from '@studio/i18n';

const AGENT_LINES = {
  claude: { 'signed-out': 'projectSetup.held.claude.signedOut', 'not-installed': 'projectSetup.held.claude.notInstalled' },
  codex: { 'signed-out': 'projectSetup.held.codex.signedOut', 'not-installed': 'projectSetup.held.codex.notInstalled' },
} as const satisfies Record<StartHold['harness'], Record<StartHold['reason'], StringKey>>;

/** One line for every place a held Start is explained: an agent app signed in here can start it, or the Project's own agent needs this (ONL-3732). */
export function startHoldLine(hold: StartHold): StringKey {
  return hold.hasLocalAgentApp ? 'projectSetup.held.agentApp' : AGENT_LINES[hold.harness][hold.reason];
}
