import { randomUUID } from 'node:crypto';
import { isOutsideAgentName, outsideAgentNameOf, type OutsideAgentName } from '@studio/events';
import type { OutsideAgentClientApp, OutsideAgentClientKind } from '../telemetry/events.js';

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

/** Telemetry only: these stay kind `other`, with one primer section (ONL-3465). */
export function appOf(name: string | undefined): OutsideAgentClientApp | undefined {
  if (name === undefined || kindOf(name) !== 'other') return undefined;
  if (name.startsWith('Visual Studio Code')) return 'vscode';
  return name === 'Zed' ? 'zed' : undefined;
}

const KINDS: readonly ClientKind[] = ['claude-code', 'codex', 'claude-desktop', 'claude-desktop-folder', 'gemini', 'other'];

/** Claude Code 2.1.336 and codex 0.172 initialize again on a 404 within the same call; the bridge says so itself, and a bridge from an older build does not (ONL-3481). */
function reinitializesOnNotFound(kind: ClientKind, saysSo: boolean): boolean {
  return kind === 'claude-code' || kind === 'codex' || saysSo;
}

export function sessionIdFor(kind: ClientKind, name?: OutsideAgentName, shown?: string): string {
  return [kind, name, shown, randomUUID()].filter((part) => part !== undefined).join('.');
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
      return sessionIdFor(kind, outsideAgentNameOf(client.name), reinitializesOnNotFound(kind, request.reinitializes) ? await shownTo(kind) : undefined);
    },
    isCurrentSession: async (sessionId) => {
      const shown = shownInSession(sessionId);
      return shown === undefined || shown === (await shownTo(kindOfSession(sessionId)));
    },
  };
}
