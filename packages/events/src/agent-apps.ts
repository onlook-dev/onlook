export const AGENT_APP_IDS = ['claude-code', 'codex', 'claude-desktop', 'antigravity'] as const;
export type AgentAppId = (typeof AGENT_APP_IDS)[number];

export function isAgentAppId(value: unknown): value is AgentAppId {
  return typeof value === 'string' && (AGENT_APP_IDS as readonly string[]).includes(value);
}

/** The app's `onlook` entry: `stale` is an old one of Onlook's, `foreign` one Onlook did not write. */
export type AgentAppEntry = 'none' | 'current' | 'stale' | 'foreign' | 'unreadable';

export type AgentAppBlocker = 'not-installed' | 'no-server';

export interface AgentAppRow {
  id: AgentAppId;
  isInstalled: boolean;
  entry: AgentAppEntry;
  blocker?: AgentAppBlocker;
  /** False where the app's sign-in cannot start from Onlook. */
  canSignIn?: false;
  /** False where Remove needs the app itself to take Onlook's entry out, and it isn't installed. */
  canRemove?: false;
}

/** By the app's own check; `pending` is a sign-in Onlook started that is still running. */
export type AgentAppSignIn = 'signed-in' | 'signed-out' | 'pending' | 'unknown';

export interface AgentAppsSnapshot {
  rows: AgentAppRow[];
  connectionFile: string;
  /** Absent while hosted MCP is off. */
  hostedUrl?: string;
}

export type AgentAppFailure = AgentAppBlocker | 'unreadable' | 'foreign' | 'cli-failed' | 'not-kept' | 'permission';

export type AgentAppResult = { ok: true; row: AgentAppRow } | { ok: false; failure: AgentAppFailure; row: AgentAppRow };

export interface AgentAppConnectRequest {
  id: AgentAppId;
  replace?: boolean;
}

export interface AgentAppActivity {
  /** Null for a client Onlook has no app for. */
  id: AgentAppId | null;
  what: 'connected' | 'called';
}
