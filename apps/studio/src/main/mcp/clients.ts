import { randomUUID } from 'node:crypto';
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

export function sessionIdFor(kind: ClientKind): string {
  return `${kind}.${randomUUID()}`;
}

export function kindOfSession(sessionId: string | undefined): ClientKind {
  const named = sessionId?.split('.')[0];
  return KINDS.find((kind) => kind === named) ?? 'other';
}
