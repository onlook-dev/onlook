import { randomUUID } from 'node:crypto';
import type { OutsideAgentClientKind } from '../telemetry/events.js';

export function kindOf(name: string | undefined): OutsideAgentClientKind {
  const key = name?.toLowerCase() ?? '';
  if (key === 'claude-code') return 'claude-code';
  if (key.includes('codex')) return 'codex';
  if (key === 'claude-ai' || key.startsWith('local-agent-mode-')) return 'claude-desktop';
  if (key === 'gemini-cli' || key.startsWith('antigravity')) return 'gemini';
  return 'other';
}

const KINDS: readonly OutsideAgentClientKind[] = ['claude-code', 'codex', 'claude-desktop', 'gemini', 'other'];

export function sessionIdFor(kind: OutsideAgentClientKind): string {
  return `${kind}.${randomUUID()}`;
}

export function kindOfSession(sessionId: string | undefined): OutsideAgentClientKind {
  const named = sessionId?.split('.')[0];
  return KINDS.find((kind) => kind === named) ?? 'other';
}
