import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { noteClaudeConnectorHeard } from './agent-apps.js';
import { appKeyOf, appKeyOfApproval, appKeyOfClient, connectedAppsIn, createConnectedApps, createFirstReplies, type Front } from './first-connection.js';
import { CLAUDE_CODE_CLIENT, createLocalAuth } from './local-auth.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function stateRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'connected-apps-'));
  roots.push(root);
  return root;
}

const storeIn = (): string => join(stateRoot(), 'mcp-connected-apps.json');

const DAY = Date.UTC(2026, 11, 11, 15);
const HOUR = 60 * 60_000;
const HERMES = { key: appKeyOfClient('Hermes Agent'), label: undefined };
const CLAUDE_CODE = { key: appKeyOfClient('claude-code'), label: 'Claude Code' };
const PROJECTS: Front = { kind: 'projects', count: 2 };
const on = { isOn: () => true, front: (): Front => PROJECTS };
const fresh = (): { keys: string[]; wasInUse: boolean } => ({ keys: [], wasInUse: false });

/** The record as Onlook opens it, on a data folder as an earlier launch left it. */
function recordOn(root: string, options: { hasOnboarded?: boolean } = {}) {
  const auth = createLocalAuth({ store: join(root, 'mcp-sign-ins.json'), ask: () => Promise.resolve(false) });
  return createFirstReplies(connectedAppsIn({ root, connectionFile: join(root, 'mcp.json') }, { approvals: () => auth.approvals(), hasOnboarded: () => options.hasOnboarded ?? false }, () => DAY), on);
}

describe('which agent apps have connected on this Mac', () => {
  test('an app Onlook knows is one app whatever its client calls itself, and any other app goes by its own name', () => {
    expect(appKeyOfClient('claude-ai')).toBe('claude-desktop');
    expect(appKeyOfClient('local-agent-mode-1')).toBe('claude-desktop');
    expect(appKeyOfClient('codex-mcp-client')).toBe('codex');
    expect(appKeyOfClient('Hermes Agent')).toBe(appKeyOf('other', 'hermes-agent'));
    expect(appKeyOfClient('Hermes Agent')).not.toBe(appKeyOfClient('Zed'));
  });

  test('an app is the same app signed in or connecting with the token', () => {
    expect(appKeyOfApproval({ clientId: 'https://opencode.ai/oauth/opencode/client.json', label: 'OpenCode' })).toBe(appKeyOfClient('opencode'));
    expect(appKeyOfApproval({ clientId: 'local-abc', label: 'Hermes Agent' })).toBe(appKeyOfClient('hermes-agent'));
    expect(appKeyOfApproval({ clientId: CLAUDE_CODE_CLIENT, label: 'Claude Code' })).toBe(appKeyOfClient('claude-code'));
    expect(appKeyOfApproval({ clientId: 'https://antigravity.google/oauth/client-metadata.json', label: 'Antigravity' })).toBe(appKeyOfClient('antigravity'));
  });

  test('a hosted agent Onlook has no kind for goes by its own name', () => {
    expect(appKeyOf('other', 'chatgpt')).not.toBe(appKeyOf('other', 'mistral'));
  });

  test('apps in the record are not new, and the file only the person can read survives a restart', () => {
    const store = storeIn();
    const first = createConnectedApps({ store, seed: () => ({ keys: ['claude-code'], wasInUse: true }) });
    expect(first.connected('claude-code')).toBe('returning');
    expect(first.connected('codex')).toBe('unrecorded');
    expect(first.connected('codex')).toBe('returning');
    expect(statSync(store).mode & 0o777).toBe(0o600);
    const again = createConnectedApps({ store, seed: () => ({ keys: ['gemini'], wasInUse: false }) });
    expect(Object.keys(again.apps()).sort()).toEqual(['claude-code', 'codex']);
    expect(again.began().hasEveryApp).toBe(false);
  });

  test('a file that exists but can’t be read is left alone, and no app reads as new', () => {
    const store = storeIn();
    writeFileSync(store, '{ not json');
    const apps = createConnectedApps({ store, seed: fresh });
    expect(apps.connected('codex')).toBe('returning');
    expect(apps.answeredFirstCall('codex')).toBe(false);
    expect(readFileSync(store, 'utf8')).toBe('{ not json');
  });
});

describe('the record as Onlook seeds it', () => {
  test('on a Mac where no agent app could have connected, an app’s first connection is its first', () => {
    const replies = recordOn(stateRoot());
    expect(replies.connected('s', HERMES)).toBe('new');
    expect(replies.firstReply('s', 'this Mac')).toStartWith('Onlook has no record of this app connecting on this Mac before, so the person most likely just set you up');
  });

  test('after an upgrade where an app connected with the token, it is told only what the record can say', () => {
    const root = stateRoot();
    writeFileSync(join(root, 'mcp.json'), '{}');
    const replies = recordOn(root);
    expect(replies.connected('s', HERMES)).toBe('unrecorded');
    expect(replies.firstReply('s', 'this Mac')).toStartWith('Onlook has no record of this app connecting on this Mac since 2026-12-11, when it began recording connections, so the person may have just set you up and may be watching');
  });

  test('after an upgrade, onboarded with no server yet, the record still isn’t whole', () => {
    const replies = recordOn(stateRoot(), { hasOnboarded: true });
    expect(replies.connected('s', CLAUDE_CODE)).toBe('unrecorded');
  });

  test('apps signed in or set up before the record began are not new, and get no first reply', () => {
    const root = stateRoot();
    writeFileSync(
      join(root, 'mcp-sign-ins.json'),
      JSON.stringify({ approvals: [{ clientId: 'https://opencode.ai/oauth/opencode/client.json', label: 'OpenCode', isSelfNamed: false, approvedAt: 1 }], registered: {}, access: {}, refresh: {} }),
    );
    mkdirSync(join(root, 'agent-apps'));
    noteClaudeConnectorHeard({ records: join(root, 'agent-apps') }, 'https://mcp.example.com/mcp');
    const replies = recordOn(root);
    expect(replies.connected('a', { key: appKeyOfClient('opencode'), label: 'OpenCode' })).toBe('returning');
    expect(replies.firstReply('a', 'this Mac')).toBeUndefined();
    replies.seated('claude-desktop.claude.x', { key: appKeyOf('claude-desktop'), label: 'Claude' });
    expect(replies.firstReply('claude-desktop.claude.x', "the person's Mac")).toBeUndefined();
    expect(replies.connected('b', HERMES)).toBe('unrecorded');
  });
});

describe('the first reply to an app’s first connection', () => {
  test('goes once per app, to the first session that calls, even when an earlier session never called', () => {
    const replies = createFirstReplies(createConnectedApps({ store: storeIn(), seed: fresh }), on);
    expect(replies.connected('idle', HERMES)).toBe('new');
    expect(replies.connected('working', HERMES)).toBe('returning');
    expect(replies.firstReply('working', 'this Mac')).toContain('Projects screen, with 2 Projects');
    expect(replies.firstReply('working', 'this Mac')).toBeUndefined();
    expect(replies.firstReply('idle', 'this Mac')).toBeUndefined();
  });

  test('names the app by the name it signed in under', () => {
    const replies = createFirstReplies(createConnectedApps({ store: storeIn(), seed: fresh }), on);
    replies.connected('s', { key: HERMES.key, label: 'Hermes Agent' });
    expect(replies.firstReply('s', 'this Mac')).toStartWith('Onlook has no record of Hermes Agent connecting');
  });

  test('never goes to a returning app, an ended session, or a session Onlook never saw connect', () => {
    const replies = createFirstReplies(createConnectedApps({ store: storeIn(), seed: () => ({ keys: ['claude-code'], wasInUse: true }) }), on);
    replies.connected('returning', CLAUDE_CODE);
    expect(replies.firstReply('returning', 'this Mac')).toBeUndefined();
    replies.connected('ended', HERMES);
    replies.ended('ended');
    expect(replies.firstReply('ended', 'this Mac')).toBeUndefined();
    expect(replies.firstReply('from-before-a-restart', 'this Mac')).toBeUndefined();
  });

  test('stays given after a restart', () => {
    const store = storeIn();
    const before = createFirstReplies(createConnectedApps({ store, seed: fresh }), on);
    before.connected('s1', HERMES);
    expect(before.firstReply('s1', 'this Mac')).toBeDefined();
    const after = createFirstReplies(createConnectedApps({ store, seed: fresh }), on);
    after.connected('s2', HERMES);
    expect(after.firstReply('s2', 'this Mac')).toBeUndefined();
  });

  test('reaches a hosted agent’s seat on its first call, once', () => {
    const replies = createFirstReplies(createConnectedApps({ store: storeIn(), seed: fresh }), on);
    const claude = { key: appKeyOf('claude-desktop'), label: 'Claude' };
    replies.seated('claude-desktop.claude.a', claude);
    replies.seated('claude-desktop.claude.a', claude);
    expect(replies.firstReply('claude-desktop.claude.a', "the person's Mac")).toStartWith("Onlook has no record of Claude connecting on the person's Mac");
    replies.seated('claude-desktop.claude.b', claude);
    expect(replies.firstReply('claude-desktop.claude.b', "the person's Mac")).toBeUndefined();
  });

  test('is held, not spent, while agent app setup is off', () => {
    let isOn = false;
    const replies = createFirstReplies(createConnectedApps({ store: storeIn(), seed: fresh }), { isOn: () => isOn, front: () => PROJECTS });
    replies.connected('s', HERMES);
    expect(replies.firstReply('s', 'this Mac')).toBeUndefined();
    isOn = true;
    expect(replies.firstReply('s', 'this Mac')).toBeDefined();
  });

  test('never goes to an app that has been connecting since before agent app setup was turned on', () => {
    let isOn = false;
    let at = DAY;
    const replies = createFirstReplies(createConnectedApps({ store: storeIn(), now: () => at, seed: fresh }), { isOn: () => isOn, front: () => PROJECTS });
    expect(replies.connected('weeks-ago', HERMES)).toBe('new');
    expect(replies.firstReply('weeks-ago', 'this Mac')).toBeUndefined();
    at += 21 * 24 * HOUR;
    isOn = true;
    replies.connected('today', HERMES);
    expect(replies.firstReply('today', 'this Mac')).toBeUndefined();
    replies.connected('just-set-up', CLAUDE_CODE);
    expect(replies.firstReply('just-set-up', 'this Mac')).toBeDefined();
  });

  test('never goes to an app that connects every day and makes its first call days later', () => {
    let at = DAY;
    const replies = createFirstReplies(createConnectedApps({ store: storeIn(), now: () => at, seed: fresh }), on);
    for (let day = 0; day < 5; day += 1) {
      at = DAY + day * 24 * HOUR;
      replies.connected(`day-${String(day)}`, HERMES);
    }
    expect(replies.firstReply('day-4', 'this Mac')).toBeUndefined();
  });

  test('goes to a first call minutes after the first connection, and not to one an hour after', () => {
    for (const [wait, isGiven] of [[HOUR - 1, true], [HOUR, false]] as const) {
      let at = DAY;
      const replies = createFirstReplies(createConnectedApps({ store: storeIn(), now: () => at, seed: fresh }), on);
      replies.connected('s', HERMES);
      at += wait;
      expect([wait, replies.firstReply('s', 'this Mac') !== undefined]).toEqual([wait, isGiven]);
    }
  });

  test('dates the record by the person’s own calendar', () => {
    const zone = process.env['TZ'];
    try {
      for (const [name, date] of [['America/Los_Angeles', '2026-12-11'], ['Asia/Tokyo', '2026-12-12']] as const) {
        process.env['TZ'] = name;
        const at = Date.UTC(2026, 11, 12, 3);
        const replies = createFirstReplies(createConnectedApps({ store: storeIn(), now: () => at, seed: () => ({ keys: [], wasInUse: true }) }), on);
        replies.connected('s', HERMES);
        expect(replies.firstReply('s', 'this Mac')).toContain(`since ${date}, when`);
      }
    } finally {
      if (zone === undefined) delete process.env['TZ'];
      else process.env['TZ'] = zone;
    }
  });

  test('still opens the reply when what is in front can’t be read', () => {
    const replies = createFirstReplies(createConnectedApps({ store: storeIn(), seed: fresh }), {
      isOn: () => true,
      front: () => {
        throw new Error('no tabs yet');
      },
    });
    replies.connected('s', HERMES);
    expect(replies.firstReply('s', 'this Mac')).toBe("Onlook has no record of this app connecting on this Mac before, so the person most likely just set you up and is watching Onlook for a sign that you're there.");
  });
});
