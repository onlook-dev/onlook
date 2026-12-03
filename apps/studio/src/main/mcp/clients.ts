import { randomUUID } from 'node:crypto';
import { isOutsideAgentName, type OutsideAgentName } from '@studio/events';
import type { OutsideAgentClientKind } from '../telemetry/events.js';

export type ClientKind = OutsideAgentClientKind | 'claude-desktop-folder';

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

const KINDS: readonly ClientKind[] = ['claude-code', 'codex', 'claude-desktop', 'claude-desktop-folder', 'gemini', 'other'];

export function sessionIdFor(kind: ClientKind, name?: OutsideAgentName): string {
  return name === undefined ? `${kind}.${randomUUID()}` : `${kind}.${name}.${randomUUID()}`;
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
  const named = sessionId?.split('.')[1];
  return isOutsideAgentName(named) ? named : NAME_OF_KIND[kindOfSession(sessionId)];
}
