import { describe, expect, it } from 'bun:test';
import { MAX_PROJECT_TABS, type WindowRecord } from '@studio/events';
import { planRestore, type RestoreProbe } from './restore.js';

const tab = (name: string): { workspacePath: string; repoIdentity: string } => ({
  workspacePath: `/w/${name}`,
  repoIdentity: `github.com/fixture/${name}`,
});

const probe = (over: Partial<RestoreProbe> = {}): RestoreProbe => ({
  exists: () => true,
  isOpen: () => false,
  openProjectCount: 0,
  ...over,
});

const paths = (record: WindowRecord, p = probe()): string[] =>
  planRestore(record, p).tabs.map((entry) => entry.workspacePath);

describe('restoring the open set (ONL-2208)', () => {
  for (const count of [0, 8, 9, 10, 15]) {
    it(`restores ${String(count)} saved Projects within the shared tab limit`, () => {
      const record: WindowRecord = {
        tabs: Array.from({ length: count }, (_, index) => tab(`project-${String(index)}`)),
        active: { kind: 'home' },
      };
      expect(planRestore(record, probe()).tabs).toEqual(record.tabs.slice(0, MAX_PROJECT_TABS));
      expect(record.tabs).toHaveLength(count);
    });
  }

  it('keeps the active Project beyond the limit without changing relative order', () => {
    const record: WindowRecord = {
      tabs: Array.from({ length: 15 }, (_, index) => tab(`project-${String(index)}`)),
      active: { kind: 'tab', workspacePath: '/w/project-14' },
    };
    expect(planRestore(record, probe())).toEqual({
      tabs: [...record.tabs.slice(0, MAX_PROJECT_TABS - 1), record.tabs[14]],
      activate: '/w/project-14',
    });
  });

  it('counts existing Projects and filters missing and duplicate entries before filling the remaining slots', () => {
    const record: WindowRecord = {
      tabs: [tab('open'), tab('gone'), tab('one'), tab('one'), tab('two'), tab('three')],
      active: { kind: 'tab', workspacePath: '/w/gone' },
    };
    expect(planRestore(record, probe({
      openProjectCount: MAX_PROJECT_TABS - 2,
      isOpen: (path) => path === '/w/open',
      exists: (path) => path !== '/w/gone',
    }))).toEqual({ tabs: [tab('one'), tab('two')] });
  });

  it('adds nothing when existing Projects already fill or exceed the limit', () => {
    const record: WindowRecord = { tabs: [tab('one')], active: { kind: 'tab', workspacePath: '/w/one' } };
    for (const openProjectCount of [MAX_PROJECT_TABS, 15]) {
      expect(planRestore(record, probe({ openProjectCount }))).toEqual({ tabs: [] });
    }
  });

  it('can still activate an already-open Project when there is no capacity left', () => {
    const record: WindowRecord = { tabs: [tab('one')], active: { kind: 'tab', workspacePath: '/w/one' } };
    expect(planRestore(record, probe({
      openProjectCount: MAX_PROJECT_TABS, isOpen: () => true,
    }))).toEqual({ tabs: [], activate: '/w/one' });
  });

  it('keeps the recorded order', () => {
    const record: WindowRecord = {
      tabs: [tab('one'), tab('two'), tab('three')],
      active: { kind: 'home' },
    };

    expect(paths(record)).toEqual(['/w/one', '/w/two', '/w/three']);
  });

  it('names the recorded active tab as the one to warm', () => {
    const record: WindowRecord = {
      tabs: [tab('one'), tab('two')],
      active: { kind: 'tab', workspacePath: '/w/two' },
    };

    expect(planRestore(record, probe()).activate).toBe('/w/two');
  });

  it('warms nothing when home was forward', () => {
    const record: WindowRecord = { tabs: [tab('one')], active: { kind: 'home' } };

    expect(planRestore(record, probe()).activate).toBeUndefined();
  });

  it('boots exactly as today on an empty record', () => {
    expect(planRestore(undefined, probe())).toEqual({ tabs: [] });
    expect(planRestore({ tabs: [], active: { kind: 'home' } }, probe())).toEqual({ tabs: [] });
  });
});

describe('a worktree that is gone', () => {
  it('drops from the set and leaves the others intact', () => {
    const record: WindowRecord = {
      tabs: [tab('one'), tab('gone'), tab('three')],
      active: { kind: 'home' },
    };
    const p = probe({ exists: (path) => path !== '/w/gone' });

    expect(paths(record, p)).toEqual(['/w/one', '/w/three']);
  });

  it('falls back to home when it was the active one, rather than stranding the window', () => {
    const record: WindowRecord = {
      tabs: [tab('one'), tab('gone')],
      active: { kind: 'tab', workspacePath: '/w/gone' },
    };
    const p = probe({ exists: (path) => path !== '/w/gone' });

    expect(planRestore(record, p).activate).toBeUndefined();
  });

  it('falls back to home for an active project that was never a member', () => {
    const record: WindowRecord = {
      tabs: [tab('one')],
      active: { kind: 'tab', workspacePath: '/w/never' },
    };

    expect(planRestore(record, probe()).activate).toBeUndefined();
  });
});

describe('what is already open', () => {
  it('is not minted twice — one tab per worktree', () => {
    const record: WindowRecord = { tabs: [tab('one'), tab('two')], active: { kind: 'home' } };
    const p = probe({ isOpen: (path) => path === '/w/one' });

    expect(paths(record, p)).toEqual(['/w/two']);
  });

  it('is still activatable when the record named it', () => {
    const record: WindowRecord = {
      tabs: [tab('one')],
      active: { kind: 'tab', workspacePath: '/w/one' },
    };
    const p = probe({ isOpen: (path) => path === '/w/one' });

    expect(planRestore(record, p)).toEqual({ tabs: [], activate: '/w/one' });
  });

  it('collapses a record that lists the same worktree twice', () => {
    const record: WindowRecord = { tabs: [tab('one'), tab('one')], active: { kind: 'home' } };

    expect(paths(record)).toEqual(['/w/one']);
  });
});
