import { describe, expect, it } from 'bun:test';
import { createFollow, frontProjectPath } from './follow.js';

const HOME = null;

function rig(front: string | null, acrossTabs = false) {
  const state: { front: string | undefined } = { front: front ?? undefined };
  const revealed: string[] = [];
  const changes: string[] = [];
  const queued: (() => void)[] = [];
  const follow = createFollow(
    {
      frontPath: () => state.front,
      reveal: (cwd) => {
        revealed.push(cwd);
        state.front = cwd;
      },
      changed: (why) => changes.push(why),
      acrossTabs: () => acrossTabs,
    },
    (run) => queued.push(run),
  );
  const settle = () => queued.splice(0).forEach((run) => run());
  return { follow, state, revealed, changes, settle };
}

describe('following an outside agent', () => {
  it('starts off, and starts when an agent\'s cursor first appears in the tab in front', () => {
    const { follow, changes } = rig('/p/a');
    expect(follow.isFollowingIn('/p/a')).toBe(false);
    follow.appeared('codex-1', '/p/a');
    expect(follow.isFollowing('codex-1', '/p/a')).toBe(true);
    expect(changes).toEqual(['agent']);
  });

  it('never starts for a cursor that appears behind another tab, on Home, or while another agent is followed', () => {
    const behind = rig('/p/b');
    behind.follow.appeared('codex-1', '/p/a');
    expect(behind.follow.isFollowingIn('/p/a')).toBe(false);
    const home = rig(HOME);
    home.follow.appeared('codex-1', '/p/a');
    expect(home.follow.isFollowingIn('/p/a')).toBe(false);
    const taken = rig('/p/a');
    taken.follow.appeared('codex-1', '/p/a');
    taken.follow.appeared('claude-2', '/p/a');
    expect(taken.follow.isFollowing('claude-2', '/p/a')).toBe(false);
  });

  it('with follow-across-tabs off, the followed agent working in another Project leaves the person in the followed tab, and may not open one', () => {
    const { follow, revealed } = rig('/p/a');
    follow.appeared('codex-1', '/p/a');
    expect(follow.mayFront('codex-1')).toBe(false);
    follow.touched('codex-1', '/p/b');
    expect(revealed).toEqual([]);
    expect(follow.isFollowing('codex-1', '/p/a')).toBe(true);
  });

  it('with follow-across-tabs off, following still moves to a Project the agent itself brought to the front', () => {
    const { follow, state, revealed } = rig('/p/a');
    follow.appeared('codex-1', '/p/a');
    state.front = '/p/b';
    follow.touched('codex-1', '/p/b');
    expect(revealed).toEqual([]);
    expect(follow.isFollowing('codex-1', '/p/b')).toBe(true);
  });

  it('with follow-across-tabs on, the followed agent carries the person to its next Project, from the followed tab only', () => {
    const { follow, state, revealed } = rig('/p/a', true);
    follow.appeared('codex-1', '/p/a');
    follow.touched('codex-1', '/p/b');
    expect(revealed).toEqual(['/p/b']);
    expect(follow.isFollowing('codex-1', '/p/b')).toBe(true);
    state.front = undefined;
    follow.touched('codex-1', '/p/c');
    expect(revealed).toEqual(['/p/b']);
  });

  it("another agent's moves never switch the person's tab", () => {
    const { follow, revealed } = rig('/p/a', true);
    follow.appeared('codex-1', '/p/a');
    follow.touched('claude-2', '/p/b');
    expect(revealed).toEqual([]);
    expect(follow.mayFront('claude-2')).toBe(false);
    expect(follow.mayFront('codex-1')).toBe(true);
  });

  it('nobody may bring a tab forward while the person is on Home, Settings, a draft or a tab they chose', () => {
    const { follow, state } = rig('/p/a', true);
    follow.appeared('codex-1', '/p/a');
    state.front = undefined;
    expect(follow.mayFront('codex-1')).toBe(false);
    state.front = '/p/other';
    expect(follow.mayFront('codex-1')).toBe(false);
  });

  it("the tab in front counts as a Project only while Settings is not open over it, Settings being a modal over the Project's tab", () => {
    const tabs = { tabs: [{ id: 'home' }, { id: 'a', workspacePath: '/p/a' }], activeId: 'a' };
    const settingsOver = new Set<number>();
    const front = () => frontProjectPath(tabs, 7, (id) => settingsOver.has(id));
    expect(front()).toBe('/p/a');
    settingsOver.add(7);
    expect(front()).toBeUndefined();
    const { follow, state } = rig('/p/a');
    follow.appeared('codex-1', '/p/a');
    state.front = front();
    expect(follow.mayFront('codex-1')).toBe(false);
    follow.touched('codex-1', '/p/b');
    expect(follow.isFollowing('codex-1', '/p/b')).toBe(false);
    expect(frontProjectPath({ tabs: tabs.tabs, activeId: 'home' }, 3, () => false)).toBeUndefined();
  });

  it('the person moving to another tab ends following; a switch an agent undoes before the turn ends does not', () => {
    const away = rig('/p/a');
    away.follow.appeared('codex-1', '/p/a');
    away.state.front = undefined;
    away.follow.personSwitched();
    away.settle();
    expect(away.follow.isFollowingIn('/p/a')).toBe(false);
    expect(away.changes).toEqual(['agent', 'tab']);
    const back = rig('/p/a');
    back.follow.appeared('codex-1', '/p/a');
    back.state.front = '/p/new';
    back.follow.personSwitched();
    back.state.front = '/p/a';
    back.settle();
    expect(back.follow.isFollowingIn('/p/a')).toBe(true);
  });

  it('after the person stops, nothing starts following in that tab again until they press Follow: not the same cursor, not a new agent', () => {
    const { follow } = rig('/p/a');
    follow.appeared('codex-1', '/p/a');
    follow.stop('pan');
    follow.touched('codex-1', '/p/a');
    follow.appeared('codex-1', '/p/a');
    follow.appeared('claude-2', '/p/a');
    expect(follow.isFollowingIn('/p/a')).toBe(false);
    follow.start('claude-2', '/p/a', 'pill');
    expect(follow.isFollowing('claude-2', '/p/a')).toBe(true);
  });

  it('with follow-across-tabs off, an agent followed in a tab behind does not hold off a new cursor in front, unless the person stopped following there', () => {
    const { follow, state } = rig('/p/y');
    follow.appeared('codex-1', '/p/y');
    follow.stop('pan');
    state.front = '/p/x';
    follow.start('claude-2', '/p/x', 'pill');
    state.front = '/p/y';
    follow.appeared('codex-1', '/p/y');
    expect(follow.isFollowing('claude-2', '/p/x')).toBe(true);
    state.front = '/p/z';
    follow.appeared('codex-3', '/p/z');
    expect(follow.isFollowing('codex-3', '/p/z')).toBe(true);
  });

  it('leaving the followed tab counts as the person stopping there', () => {
    const { follow, state, settle } = rig('/p/a');
    follow.appeared('codex-1', '/p/a');
    state.front = '/p/b';
    follow.personSwitched();
    settle();
    state.front = '/p/a';
    follow.appeared('claude-2', '/p/a');
    expect(follow.isFollowingIn('/p/a')).toBe(false);
  });

  it("a followed session that ends takes its following with it, and the next agent's cursor may start it again", () => {
    const { follow, changes } = rig('/p/a');
    follow.appeared('codex-1', '/p/a');
    follow.ended('claude-2');
    expect(follow.isFollowing('codex-1', '/p/a')).toBe(true);
    follow.ended('codex-1');
    expect(follow.isFollowingIn('/p/a')).toBe(false);
    follow.appeared('claude-2', '/p/a');
    expect(follow.isFollowing('claude-2', '/p/a')).toBe(true);
    expect(changes).toEqual(['agent', 'ended', 'agent']);
  });

  it("a followed agent whose cursor left is no longer followed, and the next agent's cursor starts following", () => {
    const { follow } = rig('/p/a');
    follow.appeared('codex-1', '/p/a');
    follow.left('codex-1', '/p/b');
    expect(follow.isFollowing('codex-1', '/p/a')).toBe(true);
    follow.left('codex-1', '/p/a');
    expect(follow.isFollowingIn('/p/a')).toBe(false);
    follow.appeared('claude-2', '/p/a');
    expect(follow.isFollowing('claude-2', '/p/a')).toBe(true);
  });
});
