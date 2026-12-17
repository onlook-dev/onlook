import '../testing/dom.js';
import { afterEach, describe, expect, test } from 'bun:test';
import type { AgentAccessGrant, AgentAccessList, OnlookState } from '@studio/events';
import { deferred, installBridge } from '../testing/bridge.js';
import { hideAgentAccess, lastUsedText, loadAgentAccess, revokeAgentAccess, useAgentAccessStore, watchAgentAccess } from './agentAccess.js';

const CLAUDE_CODE: AgentAccessGrant = { clientId: 'claude-code-client', kind: 'claude-code', name: 'Claude Code', lastUsedAt: 1_000 };
const CODEX: AgentAccessGrant = { clientId: 'codex-client', kind: 'codex', name: 'Codex', lastUsedAt: null };
const ok = (grants: AgentAccessGrant[]): AgentAccessList => ({ status: 'ok', grants });
const account = (over: Partial<OnlookState>): OnlookState => ({ revision: 1, session: 'signed-in', connection: 'connected', me: null, profile: null, ...over });

afterEach(() => hideAgentAccess());

describe('loading the list', () => {
  test('the grants the cloud lists are shown', async () => {
    installBridge({ agentAccessList: async () => ok([CLAUDE_CODE, CODEX]) });
    await loadAgentAccess();
    expect(useAgentAccessStore.getState()).toMatchObject({ phase: 'ready', grants: [CLAUDE_CODE, CODEX] });
  });

  test('a list that cannot load says so, and shows no grants', async () => {
    installBridge({ agentAccessList: async () => { throw new Error('offline'); } });
    await loadAgentAccess();
    expect(useAgentAccessStore.getState()).toMatchObject({ phase: 'failed', grants: [] });
  });

  test('with no hosted server or nobody signed in, the section is hidden', async () => {
    installBridge({ agentAccessList: async () => ({ status: 'unavailable' }) });
    await loadAgentAccess();
    expect(useAgentAccessStore.getState().phase).toBe('hidden');
  });

  test('an older answer never lands over a newer one', async () => {
    const first = deferred<AgentAccessList>();
    const answers = [first.promise, Promise.resolve(ok([CODEX]))];
    installBridge({ agentAccessList: () => answers.shift()! });
    const older = loadAgentAccess();
    await loadAgentAccess();
    first.settle(ok([CLAUDE_CODE, CODEX]));
    await older;
    expect(useAgentAccessStore.getState().grants).toEqual([CODEX]);
  });
});

describe('revoking a grant', () => {
  test('the grant leaves the list once the cloud has revoked it, and not before', async () => {
    const answer = deferred<void>();
    const asked: string[] = [];
    installBridge({ agentAccessList: async () => ok([CLAUDE_CODE, CODEX]), agentAccessRevoke: (clientId) => { asked.push(clientId); return answer.promise; } });
    await loadAgentAccess();
    const revoking = revokeAgentAccess('codex-client');
    expect(useAgentAccessStore.getState()).toMatchObject({ revoking: 'codex-client', grants: [CLAUDE_CODE, CODEX] });
    answer.settle();
    await revoking;
    expect(asked).toEqual(['codex-client']);
    expect(useAgentAccessStore.getState()).toMatchObject({ revoking: null, grants: [CLAUDE_CODE] });
  });

  test('a refused revoke keeps the grant and marks it', async () => {
    installBridge({ agentAccessList: async () => ok([CODEX]), agentAccessRevoke: async () => { throw new Error('offline'); } });
    await loadAgentAccess();
    await revokeAgentAccess('codex-client');
    expect(useAgentAccessStore.getState()).toMatchObject({ revoking: null, revokeFailed: 'codex-client', grants: [CODEX] });
  });

  test('a list asked for before the revoke finished does not bring the grant back', async () => {
    const list = deferred<AgentAccessList>();
    const answers = [Promise.resolve(ok([CODEX])), list.promise];
    installBridge({ agentAccessList: () => answers.shift()!, agentAccessRevoke: async () => {} });
    await loadAgentAccess();
    const reload = loadAgentAccess();
    await revokeAgentAccess('codex-client');
    list.settle(ok([CODEX]));
    await reload;
    expect(useAgentAccessStore.getState().grants).toEqual([]);
  });

  test('a grant given again after its revoke is listed by the next read', async () => {
    installBridge({ agentAccessList: async () => ok([CODEX]), agentAccessRevoke: async () => {} });
    await loadAgentAccess();
    await revokeAgentAccess('codex-client');
    expect(useAgentAccessStore.getState().grants).toEqual([]);
    await loadAgentAccess();
    expect(useAgentAccessStore.getState().grants).toEqual([CODEX]);
  });

  test('a revoke that answers after the section was hidden leaves the next list alone', async () => {
    for (const ends of ['succeeds', 'fails'] as const) {
      const answer = deferred<void>();
      installBridge({ agentAccessList: async () => ok([CODEX]), agentAccessRevoke: () => answer.promise });
      await loadAgentAccess();
      const revoking = revokeAgentAccess('codex-client');
      hideAgentAccess();
      await loadAgentAccess();
      if (ends === 'succeeds') answer.settle();
      else answer.refuse(new Error('offline'));
      await revoking;
      expect(useAgentAccessStore.getState()).toMatchObject({ phase: 'ready', grants: [CODEX], revoking: null, revokeFailed: null });
      hideAgentAccess();
    }
  });

  test('a revoke answers with what the cloud did, even when the section was hidden while it ran', async () => {
    for (const ends of ['succeeds', 'fails'] as const) {
      const answer = deferred<void>();
      installBridge({ agentAccessList: async () => ok([CODEX]), agentAccessRevoke: () => answer.promise });
      await loadAgentAccess();
      const revoking = revokeAgentAccess('codex-client');
      hideAgentAccess();
      if (ends === 'succeeds') answer.settle();
      else answer.refuse(new Error('offline'));
      expect(await revoking).toBe(ends === 'succeeds');
    }
  });
});

describe('following the account', () => {
  test('signing in loads the list, signing out hides it, and a new session loads it again', async () => {
    let lists = 0;
    let push: (state: OnlookState) => void = () => {};
    installBridge({
      onOnlookState: (listener) => { push = listener; return () => {}; },
      onlookState: async () => account({ revision: 1, session: 'signed-out' }),
      agentAccessList: async () => { lists += 1; return ok([CODEX]); },
    });
    const stop = watchAgentAccess();
    await Promise.resolve();
    expect(lists).toBe(0);
    push(account({ revision: 2, sessionEpoch: 1 }));
    await Promise.resolve();
    push(account({ revision: 3, sessionEpoch: 1, connection: 'offline' }));
    expect(lists).toBe(1);
    push(account({ revision: 4, session: 'signed-out' }));
    expect(useAgentAccessStore.getState().phase).toBe('hidden');
    push(account({ revision: 5, sessionEpoch: 2 }));
    expect(lists).toBe(2);
    stop();
  });

  test('the list is read once for every surface watching, and stays as it was last read once none does', async () => {
    let lists = 0;
    installBridge({
      onOnlookState: () => () => {},
      onlookState: async () => account({ revision: 1, sessionEpoch: 1 }),
      agentAccessList: async () => { lists += 1; return ok([CODEX]); },
    });
    const step = watchAgentAccess();
    const settings = watchAgentAccess();
    await Promise.resolve();
    await Promise.resolve();
    expect(lists).toBe(1);
    settings();
    settings();
    expect(useAgentAccessStore.getState()).toMatchObject({ phase: 'ready', grants: [CODEX] });
    step();
    expect(useAgentAccessStore.getState()).toMatchObject({ phase: 'ready', grants: [CODEX] });
  });

  test('watching again shows the last list until a newer one answers, keeps it when that read fails, and drops it for another account', async () => {
    let state = account({ revision: 1, sessionEpoch: 1 });
    let list: () => Promise<AgentAccessList> = async () => ok([CODEX]);
    installBridge({ onOnlookState: () => () => {}, onlookState: async () => state, agentAccessList: () => list() });
    const turn = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0); });
    const shown = (): unknown => ({ phase: useAgentAccessStore.getState().phase, grants: useAgentAccessStore.getState().grants });
    const open = async (): Promise<() => void> => { const stop = watchAgentAccess(); await turn(); return stop; };
    (await open())();

    const newer = deferred<AgentAccessList>();
    list = () => newer.promise;
    const second = await open();
    expect(shown()).toEqual({ phase: 'ready', grants: [CODEX] });
    newer.settle(ok([CLAUDE_CODE]));
    await turn();
    expect(shown()).toEqual({ phase: 'ready', grants: [CLAUDE_CODE] });
    second();

    list = async () => { throw new Error('offline'); };
    (await open())();
    expect(shown()).toEqual({ phase: 'ready', grants: [CLAUDE_CODE] });

    state = account({ revision: 2, sessionEpoch: 2 });
    list = () => new Promise(() => {});
    const other = await open();
    expect(shown()).toEqual({ phase: 'loading', grants: [] });
    other();
  });

  test('an account read that answers after the watch stopped loads nothing', async () => {
    let lists = 0;
    const first = deferred<OnlookState>();
    installBridge({
      onOnlookState: () => () => {},
      onlookState: () => first.promise,
      agentAccessList: async () => { lists += 1; return ok([CODEX]); },
    });
    const stop = watchAgentAccess();
    stop();
    first.settle(account({ revision: 1, sessionEpoch: 1 }));
    await first.promise;
    await Promise.resolve();
    expect(lists).toBe(0);
  });
});

test('last use reads in the largest whole unit, and never when the cloud has none', () => {
  const now = 10 * 24 * 3_600_000;
  expect(lastUsedText(null, now)).toEqual({ key: 'account.agentAccess.lastUsed.never' });
  expect(lastUsedText(now - 30_000, now)).toEqual({ key: 'account.agentAccess.lastUsed.justNow' });
  expect(lastUsedText(now - 3 * 3_600_000, now)).toEqual({ key: 'account.agentAccess.lastUsed.hours', params: { n: 3 } });
  expect(lastUsedText(now - 9 * 24 * 3_600_000, now)).toEqual({ key: 'account.agentAccess.lastUsed.weeks', params: { n: 1 } });
});
