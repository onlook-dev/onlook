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
  /** The local server's address, with no token in it; absent while it isn't listening. */
  localUrl?: string;
}

/** An app Onlook's local server approved on this computer. `app` is set for the apps that have a row. */
export interface AgentSignIn {
  clientId: string;
  name: string;
  /** The name is the one the app gave itself. */
  isSelfNamed: boolean;
  approvedAt: number;
  app?: AgentAppId;
}

/** `sign-in`: the app's sign-in that Onlook started ended without signing in. */
export type AgentAppFailure = AgentAppBlocker | 'unreadable' | 'foreign' | 'cli-failed' | 'not-kept' | 'permission' | 'sign-in';

/** `exited`: the CLI quit, often within moments; `timed-out`: Onlook stopped it after waiting for the browser. */
export type AgentAppSignInEndCause = 'exited' | 'timed-out';

export type AgentAppSignInEnd = { id: AgentAppId; isSignedIn: true } | { id: AgentAppId; isSignedIn: false; cause: AgentAppSignInEndCause };

export type AgentAppResult = { ok: true; row: AgentAppRow } | { ok: false; failure: AgentAppFailure; row: AgentAppRow };

export interface AgentAppConnectRequest {
  id: AgentAppId;
  replace?: boolean;
}

export interface AgentAppRemoveRequest {
  id: AgentAppId;
  /** The renderer revoked the app's grant to the account just before. */
  wasRevoked?: true;
}

export interface AgentAppActivity {
  /** Null for a client Onlook has no app for. */
  id: AgentAppId | null;
  what: 'connected' | 'called';
}

/** The cloud's name for the kind of app holding a grant; `claude-ai` is Claude chat's connector. */
export type AgentAccessKind = 'claude-code' | 'claude-ai' | 'codex' | 'chatgpt' | 'antigravity' | 'opencode' | 'other';

/** An agent app signed in to Onlook's hosted server with the person's account, on any computer. `lastUsedAt` is milliseconds since the epoch. */
export interface AgentAccessGrant {
  clientId: string;
  kind: AgentAccessKind;
  name: string;
  lastUsedAt: number | null;
}

/** `unavailable`: no hosted server for this launch, or nobody signed in. */
export type AgentAccessList = { status: 'ok'; grants: AgentAccessGrant[] } | { status: 'unavailable' };
