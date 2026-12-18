import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { isOutsideAgentName, outsideAgentNameOf, type OutsideAgentName } from '@studio/events';
import type { OutsideAgentClientApp, OutsideAgentClientKind, OutsideAgentGuideReader } from '../telemetry/events.js';

export type ClientKind = OutsideAgentClientKind | 'claude-desktop-folder';

export type Via = 'cloud' | 'local';

export function macFor(via: Via): string {
  const computer = process.platform === 'win32' ? 'PC' : 'Mac';
  return via === 'cloud' ? `the person's ${computer}` : `this ${computer}`;
}

export function telemetryKind(kind: ClientKind): OutsideAgentClientKind {
  return kind === 'claude-desktop-folder' ? 'claude-desktop' : kind;
}

export function kindOf(name: string | undefined): ClientKind {
  const key = name?.toLowerCase() ?? '';
  if (key === 'claude-code') return 'claude-code';
  if (key.includes('codex')) return 'codex';
  if (key === 'claude-ai') return 'claude-desktop';
  if (key.startsWith('local-agent-mode-')) return 'claude-desktop-folder';
  if (key === 'gemini-cli' || key.startsWith('antigravity')) return 'gemini';
  return 'other';
}

const APP_NAMES: Readonly<Record<string, OutsideAgentClientApp>> = {
  Zed: 'zed',
  opencode: 'opencode',
  'hermes-agent': 'hermes-agent',
  joycode: 'joycode',
  'Roo Code': 'roo-code',
  kilo: 'kilo-code',
  'continue-client': 'continue',
  Cline: 'cline',
  '@cline/core': 'cline',
  'gemini-cli-mcp-client': 'gemini-cli',
};

/** Telemetry only: these stay kind `other`, with one primer section (ONL-3465). An agent's own script can name itself after a project, so only the app it matches is ever sent, never the name. */
export function appOf(name: string | undefined): OutsideAgentClientApp | undefined {
  if (name === undefined || kindOf(name) !== 'other') return undefined;
  if (name.startsWith('Visual Studio Code')) return 'vscode';
  return Object.hasOwn(APP_NAMES, name) ? APP_NAMES[name] : undefined;
}

const VERSION_SHAPE = /^\d[\d.]{0,20}(?:-(?:alpha|beta|rc|canary|dev|next|nightly|preview)(?:\.\d{1,12}){0,3})?$/;

/** Telemetry only: an app names its own version, so only a release or prerelease number is ever sent. */
export function clientVersionOf(version: string | null | undefined): string | undefined {
  return VERSION_SHAPE.exec(version ?? '')?.[0];
}

const READERS: readonly [RegExp, OutsideAgentGuideReader][] = [
  [/claude-code\//i, 'claude-code'],
  [/^Claude-User\b/i, 'claude'],
  [/codex/i, 'codex'],
  [/opencode/i, 'opencode'],
  [/gemini|antigravity/i, 'gemini'],
  [/PowerShell\//i, 'powershell'],
  [/^curl\//i, 'curl'],
  [/^Wget\//i, 'wget'],
  [/python|aiohttp|httpx/i, 'python'],
  [/^node\b|undici|axios|node-fetch/i, 'node'],
  [/^Bun\//i, 'bun'],
  [/Go-http-client/i, 'go'],
  [/^Mozilla\//i, 'browser'],
];

/** Telemetry only: what fetched the setup guide, from its User-Agent, which is never sent itself. */
export function guideReaderOf(userAgent: string | undefined): OutsideAgentGuideReader {
  if (userAgent === undefined || userAgent.trim() === '') return 'none';
  return READERS.find(([pattern]) => pattern.test(userAgent))?.[1] ?? 'other';
}

/** Claude Code puts `CLAUDE_AGENT_SDK_CLIENT_APP` in its User-Agent, so a connection its CLI makes for Onlook says so. */
export const SETUP_CLIENT_APP = 'onlook-setup';

/** `claude mcp get` connects to the server it is asked about, under the same name as a person's session. */
export function isOnlookSetup(userAgent: string | undefined): boolean {
  return userAgent?.includes(`client-app/${SETUP_CLIENT_APP}`) === true;
}

const KINDS: readonly ClientKind[] = ['claude-code', 'codex', 'claude-desktop', 'claude-desktop-folder', 'gemini', 'other'];

/** Claude Code 2.1.336 and codex 0.172 initialize again on a 404 within the same call; the bridge says so itself, and a bridge from an older build does not (ONL-3481). */
function reinitializesOnNotFound(kind: ClientKind, saysSo: boolean): boolean {
  return kind === 'claude-code' || kind === 'codex' || saysSo;
}

export function sessionIdFor(kind: ClientKind, name?: OutsideAgentName, shown?: string, app?: OutsideAgentClientApp): string {
  return [kind, name, shown, app === undefined ? randomUUID() : `${app}_${randomUUID()}`].filter((part) => part !== undefined).join('.');
}

const CLIENT_APPS: readonly OutsideAgentClientApp[] = ['vscode', ...Object.values(APP_NAMES)];
const LAST_PART = /\.(?:([a-z-]+)_)?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;

/** The id is whatever the client presents, so only one shaped as Onlook issues them is read. */
function lastPartOf(sessionId: string | undefined): { app?: OutsideAgentClientApp; random: string } | undefined {
  const [, named, random] = LAST_PART.exec(sessionId ?? '') ?? [];
  if (random === undefined) return undefined;
  if (named === undefined) return { random };
  const app = CLIENT_APPS.find((known) => known === named);
  return app === undefined ? undefined : { app, random };
}

export const appOfSession = (sessionId: string | undefined): OutsideAgentClientApp | undefined => lastPartOf(sessionId)?.app;

export const telemetrySessionId = (sessionId: string | undefined): string | undefined => lastPartOf(sessionId)?.random;

const CALL_ID_KEY = randomBytes(32);

/** Keyed by a secret made each launch and never sent: a JSON-RPC id is whatever text the agent's app chose, and the session id goes out beside it. */
export function telemetryCallId(sessionId: string | undefined, requestId: string | number | undefined): string | undefined {
  const session = telemetrySessionId(sessionId);
  if (session === undefined || requestId === undefined) return undefined;
  return createHmac('sha256', CALL_ID_KEY).update(`${session}\0${typeof requestId}:${String(requestId)}`).digest('hex').slice(0, 16);
}

function middleOf(sessionId: string | undefined): string[] {
  return sessionId?.split('.').slice(1, -1) ?? [];
}

export function shownInSession(sessionId: string | undefined): string | undefined {
  return middleOf(sessionId).find((part) => !isOutsideAgentName(part));
}

export function kindOfSession(sessionId: string | undefined): ClientKind {
  const named = sessionId?.split('.')[0];
  return KINDS.find((kind) => kind === named) ?? 'other';
}

const NAME_OF_KIND: Record<ClientKind, OutsideAgentName> = {
  'claude-code': 'claude-code',
  codex: 'codex',
  'claude-desktop': 'claude',
  'claude-desktop-folder': 'claude',
  gemini: 'gemini',
  other: 'other',
};

export function agentNameOfSession(sessionId: string | undefined): OutsideAgentName {
  return middleOf(sessionId).find(isOutsideAgentName) ?? NAME_OF_KIND[kindOfSession(sessionId)];
}

export interface SessionPolicy {
  sessionIdFor: (client: { name: string }, request: { reinitializes: boolean }) => Promise<string>;
  isCurrentSession: (sessionId: string) => Promise<boolean>;
}

/** Only a client that answers a 404 by initializing again is issued an id that can go stale; every other id is served whatever changed. */
export function sessionPolicy(shownTo: (kind: ClientKind) => Promise<string>): SessionPolicy {
  return {
    sessionIdFor: async (client, request) => {
      const kind = kindOf(client.name);
      return sessionIdFor(kind, outsideAgentNameOf(client.name), reinitializesOnNotFound(kind, request.reinitializes) ? await shownTo(kind) : undefined, appOf(client.name));
    },
    isCurrentSession: async (sessionId) => {
      const shown = shownInSession(sessionId);
      return shown === undefined || shown === (await shownTo(kindOfSession(sessionId)));
    },
  };
}
