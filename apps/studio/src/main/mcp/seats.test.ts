import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import type { OutsideAgentPresenceEvent } from '@studio/events';
import { LEAVE_MS } from './presence.js';
import { createSeats } from './seats.js';

function desk(front = '/p/a', acrossTabs = false) {
  const state = { front: front as string | undefined };
  const sent: OutsideAgentPresenceEvent[] = [];
  const seats = createSeats({
    frontPath: () => state.front,
    reveal: (cwd) => {
      state.front = cwd;
    },
    docIdOf: () => 'd',
    emit: (_cwd, event) => sent.push(event),
    acrossTabs: () => acrossTabs,
  });
  const bring = (cwd: string): void => {
    state.front = cwd;
    seats.agentBroughtTab();
  };
  return { seats, state, bring, last: () => sent.at(-1) };
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('a followed session that goes quiet', () => {
  test("is followed no more once it has been silent for LEAVE_MS, however often another session works in the same Project, and that session's cursor is then followed", () => {
    const { seats } = desk();
    seats.place('codex.A', '/p/a', 'codex', { nodeId: 'f1' });
    expect(seats.follow.isFollowing('codex.A', '/p/a')).toBe(true);
    for (let elapsed = 0; elapsed < LEAVE_MS + 30_000; elapsed += 30_000) {
      jest.advanceTimersByTime(30_000);
      seats.place('claude-code.B', '/p/a', 'claude-code', { nodeId: 'f2' });
    }
    expect(seats.follow.isFollowing('codex.A', '/p/a')).toBe(false);
    expect(seats.follow.isFollowing('claude-code.B', '/p/a')).toBe(true);
    expect(seats.cursors.presenceOf('/p/a')?.target?.nodeId).toBe('f2');
  });

  test("is kept by none of another session's calls that name the Project", () => {
    const { seats } = desk();
    seats.place('codex.A', '/p/a', 'codex', { nodeId: 'f1' });
    for (let elapsed = 0; elapsed < LEAVE_MS + 30_000; elapsed += 30_000) {
      jest.advanceTimersByTime(30_000);
      seats.noteCall('claude-code.B', '/p/a');
    }
    expect(seats.follow.isFollowingIn('/p/a')).toBe(false);
    expect(seats.cursors.presenceOf('/p/a')).toBeUndefined();
  });

  test("stays while its own calls keep coming, even ones that move nothing", () => {
    const { seats } = desk();
    seats.place('codex.A', '/p/a', 'codex', { nodeId: 'f1' });
    for (let elapsed = 0; elapsed < 3 * LEAVE_MS; elapsed += 30_000) {
      jest.advanceTimersByTime(30_000);
      seats.noteCall('codex.A', '/p/a');
    }
    expect(seats.follow.isFollowing('codex.A', '/p/a')).toBe(true);
  });

  test("blocks nothing once another agent's call brings its own Project forward: with follow-across-tabs off that agent is followed there at once", async () => {
    const quietThenCreate = async (acrossTabs: boolean) => {
      const { seats, bring } = desk('/p/x', acrossTabs);
      seats.place('claude-code.B', '/p/x', 'claude-code', { nodeId: 'f1' });
      jest.advanceTimersByTime(30_000);
      const create = seats.watchFronting('codex.C', 'codex', undefined);
      bring('/p/y');
      await seats.arrive('codex.C', create(), 'codex', () => Promise.resolve('f2'));
      return seats;
    };
    const off = await quietThenCreate(false);
    expect(off.follow.isFollowing('codex.C', '/p/y')).toBe(true);
    expect(off.cursors.presenceOf('/p/y')?.target?.nodeId).toBe('f2');
    const on = await quietThenCreate(true);
    expect(on.follow.isFollowing('claude-code.B', '/p/x')).toBe(true);
    expect(on.follow.isFollowingIn('/p/y')).toBe(false);
  });

  test('that brought another Project forward and placed no cursor there is followed no more after LEAVE_MS, and the next session there is followed', () => {
    const { seats, bring } = desk();
    seats.place('codex.A', '/p/a', 'codex', { nodeId: 'f1' });
    const fronted = seats.watchFronting('codex.A', 'codex');
    bring('/p/b');
    fronted();
    expect(seats.follow.isFollowing('codex.A', '/p/b')).toBe(true);
    jest.advanceTimersByTime(LEAVE_MS + 1);
    expect(seats.follow.isFollowingIn('/p/b')).toBe(false);
    seats.place('claude-code.B', '/p/b', 'claude-code', { nodeId: 'f2' });
    expect(seats.follow.isFollowing('claude-code.B', '/p/b')).toBe(true);
  });
});

describe('a tab brought forward during a call', () => {
  test("carries following and the followed session's cursor there; another session's, or one after the person stopped following, carries nothing", () => {
    const { seats, state, bring } = desk();
    seats.place('codex.A', '/p/a', 'codex', { nodeId: 'f1' });
    const other = seats.watchFronting('claude-code.B', 'claude-code');
    bring('/p/b');
    other();
    expect(seats.follow.isFollowingIn('/p/b')).toBe(false);
    expect(seats.cursors.presenceOf('/p/b')).toBeUndefined();
    state.front = '/p/a';
    const own = seats.watchFronting('codex.A', 'codex');
    bring('/p/b');
    own();
    expect(seats.follow.isFollowing('codex.A', '/p/b')).toBe(true);
    expect(seats.cursors.presenceOf('/p/b')?.agent).toBe('codex');
    state.front = '/p/b';
    const afterStop = seats.watchFronting('codex.A', 'codex');
    seats.follow.stop('pan');
    bring('/p/c');
    afterStop();
    expect(seats.follow.isFollowingIn('/p/c')).toBe(false);
    expect(seats.cursors.presenceOf('/p/c')).toBeUndefined();
  });
});

describe('a tab the person brings forward during a call', () => {
  const first = (nodeId: string | undefined) => () => Promise.resolve(nodeId);
  const settled = () => new Promise<void>((resolve) => queueMicrotask(resolve));

  test('starts no following there and shows no cursor there', async () => {
    const { seats, state } = desk('/p/a');
    seats.place('codex.A', '/p/a', 'codex', { nodeId: 'f1' });
    const call = seats.watchFronting('codex.A', 'codex', '/p/a');
    state.front = '/p/b';
    seats.personSwitched();
    await settled();
    await seats.arrive('codex.A', call(), 'codex', first('f2'));
    expect(seats.follow.isFollowingIn('/p/b')).toBe(false);
    expect(seats.cursors.presenceOf('/p/b')).toBeUndefined();
  });

  test('from Home starts no following in the Project the person opened', async () => {
    const { seats, state } = desk();
    state.front = undefined;
    const call = seats.watchFronting('codex.A', 'codex', undefined);
    state.front = '/p/b';
    seats.personSwitched();
    await settled();
    await seats.arrive('codex.A', call(), 'codex', first('f2'));
    expect(seats.follow.isFollowingIn('/p/b')).toBe(false);
    expect(seats.cursors.presenceOf('/p/b')).toBeUndefined();
  });

  test('by closing Settings over it shows no cursor and starts no following', async () => {
    const { seats, state } = desk();
    state.front = undefined;
    const call = seats.watchFronting('codex.A', 'codex', undefined);
    state.front = '/p/a';
    await seats.arrive('codex.A', call(), 'codex', first('f1'));
    expect(seats.follow.isFollowingIn('/p/a')).toBe(false);
    expect(seats.cursors.presenceOf('/p/a')).toBeUndefined();
  });

  test('just as the call answers carries no following from the followed tab', async () => {
    const { seats, state } = desk('/p/a');
    seats.place('codex.A', '/p/a', 'codex', { nodeId: 'f1' });
    const call = seats.watchFronting('codex.A', 'codex', undefined);
    state.front = '/p/b';
    seats.personSwitched();
    await seats.arrive('codex.A', call(), 'codex', first('f2'));
    expect(seats.follow.isFollowingIn('/p/b')).toBe(false);
    expect(seats.cursors.presenceOf('/p/b')).toBeUndefined();
  });
});

describe("a tab the agent's own reveal brings forward during a call", () => {
  const first = (nodeId: string | undefined) => () => Promise.resolve(nodeId);
  const settled = () => new Promise<void>((resolve) => queueMicrotask(resolve));

  test('from Home, as create_project does, has the person following it in the new Project, with its cursor on the first Frame', async () => {
    const { seats, state, bring } = desk();
    state.front = undefined;
    const create = seats.watchFronting('claude.A', 'claude', undefined);
    bring('/p/new');
    await seats.arrive('claude.A', create(), 'claude', first('f1'));
    expect(seats.follow.isFollowing('claude.A', '/p/new')).toBe(true);
    expect(seats.cursors.presenceOf('/p/new')?.target?.nodeId).toBe('f1');
  });

  test('from Home, as open_folder does for a folder Onlook did not know when the call began, has the person following it there', async () => {
    const { seats, state, bring } = desk();
    state.front = undefined;
    const open = seats.watchFronting('codex.A', 'codex', undefined);
    bring('/srv/site');
    await seats.arrive('codex.A', open(), 'codex', first('f1'));
    expect(seats.follow.isFollowing('codex.A', '/srv/site')).toBe(true);
    expect(seats.cursors.presenceOf('/srv/site')?.target?.nodeId).toBe('f1');
  });

  test('after a tab change of the person\'s earlier in the same call still counts as the agent\'s', async () => {
    const { seats, state, bring } = desk('/p/a');
    seats.place('codex.A', '/p/a', 'codex', { nodeId: 'f1' });
    const create = seats.watchFronting('codex.A', 'codex', undefined);
    state.front = '/p/b';
    seats.personSwitched();
    await settled();
    bring('/p/new');
    await seats.arrive('codex.A', create(), 'codex', first('f9'));
    expect(seats.follow.isFollowing('codex.A', '/p/new')).toBe(true);
    expect(seats.cursors.presenceOf('/p/new')?.target?.nodeId).toBe('f9');
  });

  test('counts for nothing once the person brings another tab forward after it', async () => {
    const { seats, state, bring } = desk('/p/a');
    seats.place('codex.A', '/p/a', 'codex', { nodeId: 'f1' });
    const create = seats.watchFronting('codex.A', 'codex', undefined);
    bring('/p/new');
    state.front = '/p/b';
    seats.personSwitched();
    await seats.arrive('codex.A', create(), 'codex', first('f9'));
    expect(seats.follow.isFollowingIn('/p/b')).toBe(false);
    expect(seats.cursors.presenceOf('/p/b')).toBeUndefined();
  });
});

describe('a session that has ended', () => {
  test('is never seated again by a call that finishes after it ended, so the next session is followed and Follow cannot follow it', () => {
    const { seats, last } = desk();
    seats.place('codex.A', '/p/a', 'codex', { nodeId: 'f1' });
    seats.end('codex.A');
    expect(seats.place('codex.A', '/p/a', 'codex', { nodeId: 'f1' })).toBeNull();
    expect(last()).toMatchObject({ presence: null, following: false });
    seats.personFollow({ docId: 'd', intent: 1, following: true });
    expect(seats.follow.isFollowingIn('/p/a')).toBe(false);
    seats.place('claude-code.B', '/p/a', 'claude-code', { nodeId: 'f2' });
    expect(seats.follow.isFollowing('claude-code.B', '/p/a')).toBe(true);
  });
});

describe('a new session of the agent the person follows', () => {
  test("takes the cursor and following at its first call in the Project, and the earlier session's calls then move no cursor", () => {
    const { seats } = desk();
    seats.place('claude-code.A', '/p/a', 'claude-code', { nodeId: 'f1' });
    expect(seats.place('claude-code.B', '/p/a', 'claude-code', { nodeId: 'f2' })).not.toBeNull();
    expect(seats.follow.isFollowing('claude-code.B', '/p/a')).toBe(true);
    expect(seats.cursors.presenceOf('/p/a')?.target?.nodeId).toBe('f2');
    expect(seats.place('claude-code.A', '/p/a', 'claude-code', { nodeId: 'f1' })).toBeNull();
    expect(seats.follow.isFollowing('claude-code.B', '/p/a')).toBe(true);
  });

  test("of another agent takes nothing: its calls work without a cursor while the followed session's stays", () => {
    const { seats } = desk();
    seats.place('codex.A', '/p/a', 'codex', { nodeId: 'f1' });
    expect(seats.place('claude-code.B', '/p/a', 'claude-code', { nodeId: 'f2' })).toBeNull();
    expect(seats.follow.isFollowing('codex.A', '/p/a')).toBe(true);
    expect(seats.cursors.presenceOf('/p/a')?.target?.nodeId).toBe('f1');
  });
});

describe("an agent's call that leaves a Project in front", () => {
  const first = (nodeId: string | undefined) => () => Promise.resolve(nodeId);

  test('that it made or opened has the person following it there, with its cursor on the first Frame, before any point_at', async () => {
    const { seats, bring, last } = desk('/p/a');
    const create = seats.watchFronting('claude.A', 'claude', undefined);
    bring('/p/new');
    await seats.arrive('claude.A', create(), 'claude', first('f1'));
    expect(seats.follow.isFollowing('claude.A', '/p/new')).toBe(true);
    expect(seats.cursors.presenceOf('/p/new')?.target?.nodeId).toBe('f1');
    expect(last()).toMatchObject({ following: true, presence: { target: { nodeId: 'f1' } } });

    const open = seats.watchFronting('claude.A', 'claude', '/p/b');
    bring('/p/b');
    await seats.arrive('claude.A', open(), 'claude', first('f2'));
    expect(seats.follow.isFollowing('claude.A', '/p/b')).toBe(true);
    expect(seats.cursors.presenceOf('/p/b')?.target?.nodeId).toBe('f2');
  });

  test('that was already in front has the person following at its first call naming it', async () => {
    const { seats } = desk('/p/a');
    const call = seats.watchFronting('codex.A', 'codex', '/p/a');
    await seats.arrive('codex.A', call(), 'codex', first('f1'));
    expect(seats.follow.isFollowing('codex.A', '/p/a')).toBe(true);
    expect(seats.cursors.presenceOf('/p/a')?.target?.nodeId).toBe('f1');
  });

  test('shows nothing in a Project the call neither named nor brought forward, or with Home or Settings in front', async () => {
    const { seats, state } = desk('/p/a');
    const behind = seats.watchFronting('codex.A', 'codex', '/p/b');
    expect(behind()).toBeUndefined();
    state.front = undefined;
    const home = seats.watchFronting('codex.A', 'codex', '/p/a');
    expect(home()).toBeUndefined();
    await seats.arrive('codex.A', '/p/a', 'codex', first('f1'));
    expect(seats.cursors.presenceOf('/p/a')).toBeUndefined();
    expect(seats.follow.isFollowingIn('/p/a')).toBe(false);
  });

  test('where the person stopped following shows the cursor but starts no following until they press Follow', async () => {
    const { seats } = desk('/p/a');
    seats.place('codex.A', '/p/a', 'codex', { nodeId: 'f1' });
    seats.follow.stop('pan');
    jest.advanceTimersByTime(LEAVE_MS + 1);
    const call = seats.watchFronting('codex.A', 'codex', '/p/a');
    await seats.arrive('codex.A', call(), 'codex', first('f1'));
    expect(seats.cursors.presenceOf('/p/a')?.target?.nodeId).toBe('f1');
    expect(seats.follow.isFollowingIn('/p/a')).toBe(false);
  });

  test("where the person follows another agent leaves that agent's cursor; a newer session of the followed agent takes over", async () => {
    const { seats } = desk('/p/a');
    seats.place('codex.A', '/p/a', 'codex', { nodeId: 'f1' });
    await seats.arrive('claude.B', seats.watchFronting('claude.B', 'claude', '/p/a')(), 'claude', first('f2'));
    expect(seats.follow.isFollowing('codex.A', '/p/a')).toBe(true);
    expect(seats.cursors.presenceOf('/p/a')?.target?.nodeId).toBe('f1');
    await seats.arrive('codex.C', seats.watchFronting('codex.C', 'codex', '/p/a')(), 'codex', first('f2'));
    expect(seats.follow.isFollowing('codex.C', '/p/a')).toBe(true);
    expect(seats.cursors.presenceOf('/p/a')?.target?.nodeId).toBe('f2');
  });

  test('that only named another Project leaves the person in the followed tab with follow-across-tabs off, and carries them there with it on', () => {
    const off = desk('/p/a');
    off.seats.place('codex.A', '/p/a', 'codex', { nodeId: 'f1' });
    off.seats.place('codex.A', '/p/b', 'codex', { nodeId: 'f2' });
    expect(off.state.front).toBe('/p/a');
    expect(off.seats.follow.isFollowing('codex.A', '/p/a')).toBe(true);
    const on = desk('/p/a', true);
    on.seats.place('codex.A', '/p/a', 'codex', { nodeId: 'f1' });
    on.seats.place('codex.A', '/p/b', 'codex', { nodeId: 'f2' });
    expect(on.state.front).toBe('/p/b');
    expect(on.seats.follow.isFollowing('codex.A', '/p/b')).toBe(true);
  });

  test("that the followed session brought forward carries following with its cursor on a Frame there, not an empty one", async () => {
    const { seats, bring } = desk('/p/a');
    seats.place('codex.A', '/p/a', 'codex', { nodeId: 'f1' });
    const create = seats.watchFronting('codex.A', 'codex', undefined);
    bring('/p/new');
    await seats.arrive('codex.A', create(), 'codex', first('f9'));
    expect(seats.follow.isFollowing('codex.A', '/p/new')).toBe(true);
    expect(seats.cursors.presenceOf('/p/new')?.target?.nodeId).toBe('f9');
  });
});
