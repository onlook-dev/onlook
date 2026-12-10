import type { AgentAccessGrant, AgentAccessKind, AgentAccessList } from '@studio/events';
import type { OutsideAgentClientKind } from '../telemetry/events.js';
import type { AgentRelay, AgentRelayClient } from './client.js';

export interface AgentAccessDeps {
  relay: () => Pick<AgentRelay, 'clients' | 'revoke'> | undefined;
  isSignedIn: () => boolean;
  revoked: (kind: OutsideAgentClientKind, outcome: 'ok' | 'error') => void;
}

function grantOf(client: AgentRelayClient): AgentAccessGrant {
  const kind: AgentAccessKind = client.kind;
  return { clientId: client.clientId, kind, name: client.name, lastUsedAt: client.lastUsedAt };
}

function telemetryKindOf(kind: AgentAccessKind): OutsideAgentClientKind {
  switch (kind) {
    case 'claude-code':
    case 'codex':
      return kind;
    case 'claude-ai':
      return 'claude-desktop';
    case 'antigravity':
      return 'gemini';
    default:
      return 'other';
  }
}

export function agentAccess({ relay, isSignedIn, revoked }: AgentAccessDeps) {
  const kinds = new Map<string, AgentAccessKind>();
  return {
    async list(): Promise<AgentAccessList> {
      const current = relay();
      if (current === undefined || !isSignedIn()) return { status: 'unavailable' };
      const grants = (await current.clients()).map(grantOf);
      for (const grant of grants) kinds.set(grant.clientId, grant.kind);
      return { status: 'ok', grants };
    },
    async revoke(clientId: unknown): Promise<void> {
      if (typeof clientId !== 'string' || clientId === '') throw new Error('unknown agent app');
      const current = relay();
      if (current === undefined || !isSignedIn()) throw new Error('agent access unavailable');
      const kind = telemetryKindOf(kinds.get(clientId) ?? 'other');
      try {
        await current.revoke(clientId);
      } catch (error) {
        revoked(kind, 'error');
        throw error;
      }
      kinds.delete(clientId);
      revoked(kind, 'ok');
    },
  };
}
