import { describe, expect, test } from 'bun:test';
import { outcome } from '@studio/fixtures';
import type { AgentRelay, AgentRelayClient } from './client.js';
import { agentAccess } from './agent-access.js';

const CLAUDE_CHAT: AgentRelayClient = { kind: 'claude-ai', clientId: 'https://claude.ai/oauth/mcp-oauth-client-metadata', name: 'Claude', grantedScopes: ['mcp'], lastUsedAt: 1_765_000_000_000 };
const CODEX: AgentRelayClient = { kind: 'codex', clientId: 'codex-1', name: 'Codex', grantedScopes: ['mcp'], lastUsedAt: null };

function fakeRelay(clients: AgentRelayClient[], options: { failList?: boolean; failRevoke?: boolean } = {}) {
  const revokedIds: string[] = [];
  const relay: Pick<AgentRelay, 'clients' | 'revoke'> = {
    clients: async () => {
      if (options.failList === true) throw new Error('cloud unreachable');
      return clients;
    },
    revoke: async (clientId) => {
      if (options.failRevoke === true) throw new Error('cloud unreachable');
      revokedIds.push(clientId);
    },
  };
  return { relay, revokedIds };
}

function setup(relay: Pick<AgentRelay, 'clients' | 'revoke'> | undefined, signedIn = true) {
  const reports: Array<[string, string]> = [];
  const access = agentAccess({ relay: () => relay, isSignedIn: () => signedIn, revoked: (kind, result) => reports.push([kind, result]) });
  return { access, reports };
}

describe('listing the agent apps with access', () => {
  test('each grant arrives with its kind, name and last use, and without its scopes', async () => {
    const { access } = setup(fakeRelay([CLAUDE_CHAT, CODEX]).relay);
    expect(await access.list()).toStrictEqual({
      status: 'ok',
      grants: [
        { clientId: CLAUDE_CHAT.clientId, kind: 'claude-ai', name: 'Claude', lastUsedAt: 1_765_000_000_000 },
        { clientId: 'codex-1', kind: 'codex', name: 'Codex', lastUsedAt: null },
      ],
    });
  });

  test('with no hosted server, or nobody signed in, the list is unavailable and the cloud is not asked', async () => {
    expect(await setup(undefined).access.list()).toEqual({ status: 'unavailable' });
    let asked = 0;
    const relay: Pick<AgentRelay, 'clients' | 'revoke'> = { clients: async () => { asked += 1; return []; }, revoke: async () => {} };
    expect(await setup(relay, false).access.list()).toEqual({ status: 'unavailable' });
    expect(asked).toBe(0);
  });

  test('a cloud that cannot answer rejects, so the screen can say so', async () => {
    const { access } = setup(fakeRelay([CODEX], { failList: true }).relay);
    expect(await outcome(access.list())).toThrow('cloud unreachable');
  });
});

describe('revoking an agent app', () => {
  test('asks the cloud to revoke that grant, and reports the app it was', async () => {
    const { relay, revokedIds } = fakeRelay([CLAUDE_CHAT]);
    const { access, reports } = setup(relay);
    await access.list();
    await access.revoke(CLAUDE_CHAT.clientId);
    expect(revokedIds).toEqual([CLAUDE_CHAT.clientId]);
    expect(reports).toEqual([['claude-desktop', 'ok']]);
  });

  test('a revoke the cloud refused rejects and is reported as an error', async () => {
    const { relay } = fakeRelay([CODEX], { failRevoke: true });
    const { access, reports } = setup(relay);
    await access.list();
    expect(await outcome(access.revoke('codex-1'))).toThrow('cloud unreachable');
    expect(reports).toEqual([['codex', 'error']]);
  });

  test('signed out, nothing is revoked', async () => {
    const { relay, revokedIds } = fakeRelay([CODEX]);
    expect(await outcome(setup(relay, false).access.revoke('codex-1'))).toThrow();
    expect(revokedIds).toEqual([]);
  });

  test('an id that is not a string never reaches the cloud', async () => {
    const { relay, revokedIds } = fakeRelay([CODEX]);
    expect(await outcome(setup(relay).access.revoke(42))).toThrow();
    expect(revokedIds).toEqual([]);
  });
});
