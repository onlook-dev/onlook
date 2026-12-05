export const AGENT_APP_IDS = ['claude-code', 'codex', 'claude-desktop', 'antigravity'] as const;
export type AgentAppId = (typeof AGENT_APP_IDS)[number];

export function isAgentAppId(value: unknown): value is AgentAppId {
  return typeof value === 'string' && (AGENT_APP_IDS as readonly string[]).includes(value);
}

/** What the app's settings hold under the name `onlook`: `stale` is Onlook's entry for an older address or token, `foreign` an entry Onlook did not write. */
export type AgentAppEntry = 'none' | 'current' | 'stale' | 'foreign' | 'unreadable';

/** What stops a Connect before it touches anything. */
export type AgentAppBlocker = 'not-installed' | 'no-server' | 'needs-node';

export interface AgentAppRow {
  id: AgentAppId;
  isInstalled: boolean;
  entry: AgentAppEntry;
  blocker?: AgentAppBlocker;
}

/** `connectionFile` is where Onlook writes its server's address, which an agent Onlook cannot set up reads for itself. */
export interface AgentAppsSnapshot {
  rows: AgentAppRow[];
  connectionFile: string;
}

/** `permission` is a settings file Onlook may not write. */
export type AgentAppFailure = AgentAppBlocker | 'unreadable' | 'foreign' | 'cli-failed' | 'not-kept' | 'permission';

export type AgentAppResult = { ok: true; row: AgentAppRow } | { ok: false; failure: AgentAppFailure; row: AgentAppRow };

export interface AgentAppConnectRequest {
  id: AgentAppId;
  /** Replaces an `onlook` entry Onlook did not write. */
  replace?: boolean;
}

/** An outside agent reached Onlook's server: `connected` on its handshake, `called` on its first tool call. */
export interface AgentAppActivity {
  /** Null for a client Onlook has no app for. */
  id: AgentAppId | null;
  what: 'connected' | 'called';
}
