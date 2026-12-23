import { describe, expect, it } from 'bun:test';
import type { UpdateState, UpdateStatus } from '@studio/events';
import { menuRow, pillKey, presentation } from './update.js';

/** Written out: derived from the table it would always agree. */
const ALL_STATUSES: UpdateStatus[] = [
  'unsupported',
  'idle',
  'checking',
  'available',
  'downloading',
  'downloaded',
  'up-to-date',
  'error',
];

const background = (status: UpdateStatus): UpdateState => ({ status });
const asked = (status: UpdateStatus): UpdateState => ({ status, requested: true });

describe('the update pill', () => {
  it('explains paused updates while keeping an explicit retry available in the menu', () => {
    expect(pillKey({ status: 'error', message: 'UPDATE_AUTHORIZATION_DENIED' })).toBe('topbar.update.authorizationDenied');
    expect(presentation('error', 'UPDATE_AUTHORIZATION_DENIED').menu).toEqual({ key: 'menu.update.check', enabled: true });
  });
  it('stays out of the band for a check the user never asked for', () => {
    const silent = ALL_STATUSES.filter((status) => pillKey(background(status)) === null);
    expect(silent).toEqual(['unsupported', 'idle', 'checking', 'up-to-date']);
  });

  it('shows a real update whoever asked', () => {
    const news = ALL_STATUSES.filter((status) => pillKey(background(status)) !== null);
    expect(news).toEqual(['available', 'downloading', 'downloaded', 'error']);
  });

  it('answers the user their own check, through to the verdict', () => {
    expect(pillKey(asked('checking'))).toBe('topbar.update.checking');
    expect(pillKey(asked('up-to-date'))).toBe('topbar.update.upToDate');
  });

  it('tells the user to free disk space for a disk-full update failure', () => {
    expect(presentation('error', 'No space left on device').pill).toBe('topbar.update.diskFull');
    expect(presentation('error', 'ENOSPC: write').pill).toBe('topbar.update.diskFull');
    expect(presentation('error', 'download interrupted').pill).toBe('topbar.update.failed');
  });

  it('keeps the disk-full wording in the band, which nobody asks for', () => {
    expect(pillKey({ status: 'error', message: 'ENOSPC: write' })).toBe('topbar.update.diskFull');
  });

  it('draws no pill for exactly the two states the menu has nothing to say about', () => {
    const silent = ALL_STATUSES.filter((status) => presentation(status).pill === null);
    expect(silent).toEqual(['unsupported', 'idle']);
  });
});

describe('the Check item is clickable exactly where clicking helps', () => {
  it('stays reachable after a failed check — the offline-bricks-the-menu regression', () => {
    expect(presentation('error').menu.enabled).toBe(true);
    expect(presentation('unsupported').menu.enabled).toBe(false);
  });
});

describe('the update row every menu draws (ONL-3185)', () => {
  it('says updates are unavailable, and offers no press, on a build that cannot update', () => {
    expect(menuRow({ status: 'unsupported', message: 'Source builds do not update themselves.' }))
      .toEqual({ label: 'menu.update.unavailable', percent: 0, isDisabled: true });
  });

  it('offers a check on an idle build and after a failed one', () => {
    expect(menuRow({ status: 'idle' })).toEqual({ label: 'menu.update.check', percent: 0 });
    expect(menuRow({ status: 'error', message: 'download interrupted' })).toEqual({ label: 'menu.update.check', percent: 0 });
  });

  it('carries the percent for the one label that holds it', () => {
    expect(menuRow({ status: 'downloading', percent: 42 })).toEqual({ label: 'menu.update.downloadingPercent', percent: 42, isDisabled: true });
  });

  it('names a check but offers none before main has answered', () => {
    expect(menuRow(undefined)).toEqual({ label: 'menu.update.check', percent: 0, isDisabled: true });
  });

  // `main/app-commands/` refuses a press by this same answer, so the menus and the dispatch cannot disagree.
  it('greys every state whose own words are the answer', () => {
    const live = ALL_STATUSES.filter((status) => menuRow(background(status)).isDisabled !== true);
    expect(live).toEqual(['idle', 'error']);
    for (const status of ALL_STATUSES) {
      expect(menuRow(background(status)).isDisabled !== true).toBe(presentation(status).menu.enabled);
    }
  });
});
