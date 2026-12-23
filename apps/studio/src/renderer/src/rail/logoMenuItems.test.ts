import { describe, expect, it } from 'bun:test';
import { APP_COMMANDS, APP_COMMAND_ORDER, IDLE_UPDATE_STATE, type AppCommand, type UpdateState } from '@studio/events';
import { en } from '@studio/i18n/strings';
import { logoMenuGroups } from './logoMenuItems.js';

const ALL = APP_COMMAND_ORDER;
const APP_MENU_ONLY: readonly AppCommand[] = ['about', 'full-screen', 'task-manager'];
const LOGO = ALL.filter((command) => !APP_MENU_ONLY.includes(command));

function commandsIn(groups: ReturnType<typeof logoMenuGroups>): AppCommand[] {
  return groups.flatMap((group) => group.items.map((item) => item.command));
}

describe('what the logo menu offers', () => {
  it('draws every command the host reports, once each, but the app menu\'s own About, Full Screen and Task Manager', () => {
    expect(commandsIn(logoMenuGroups(ALL, IDLE_UPDATE_STATE)).sort()).toEqual(LOGO.sort());
  });

  it('leaves out Reset Studio when the host does not report it', () => {
    const without = ALL.filter((command) => command !== 'reset-studio');
    expect(commandsIn(logoMenuGroups(without, IDLE_UPDATE_STATE))).not.toContain('reset-studio');
    expect(commandsIn(logoMenuGroups(without, IDLE_UPDATE_STATE)).sort()).toEqual(LOGO.filter((command) => command !== 'reset-studio').sort());
  });

  it('drops a group with nothing left in it rather than drawing an empty submenu', () => {
    const studioOnly = ALL.filter((command) => APP_COMMANDS[command].group === 'studio');
    expect(logoMenuGroups(studioOnly, IDLE_UPDATE_STATE).map((group) => group.id)).toEqual(['studio']);
  });
});

describe('the order the logo menu draws (ONL-2563)', () => {
  it('opens on Settings and Check for Updates, and ends on Reset and Quit', () => {
    const groups = logoMenuGroups(ALL, IDLE_UPDATE_STATE);
    expect(groups.map((group) => group.id)).toEqual(['studio', 'file', 'edit', 'view', 'exit']);
    expect(groups[0]?.items.map((item) => item.command)).toEqual([
      'settings',
      'check-for-updates',
    ]);
    expect(groups.at(-1)?.items.map((item) => item.command)).toEqual(['reset-studio', 'quit']);
  });

  it('rules off the submenus and the two that end the app, and nothing between the submenus', () => {
    const ruled = logoMenuGroups(ALL, IDLE_UPDATE_STATE)
      .filter((group) => group.hasRuleAbove)
      .map((group) => group.id);
    expect(ruled).toEqual(['file', 'exit']);
  });

  /* A rule at the menu's top edge has nothing above it to separate, so the
     descriptor's flag is not the whole answer. */
  it('draws no rule above the first group it draws, whatever the descriptor says', () => {
    const fileOnly = ALL.filter((command) => APP_COMMANDS[command].group === 'file');
    expect(logoMenuGroups(fileOnly, IDLE_UPDATE_STATE).map((group) => group.hasRuleAbove)).toEqual([false]);
  });

  it('keeps the rule above Quit when the host does not offer Reset Studio', () => {
    const groups = logoMenuGroups(ALL.filter((command) => command !== 'reset-studio'), IDLE_UPDATE_STATE);
    const exit = groups.find((group) => group.id === 'exit');
    expect(exit?.items.map((item) => item.command)).toEqual(['quit']);
    expect(exit?.hasRuleAbove).toBe(true);
  });
});

describe('the accelerators the logo menu shows', () => {
  const keysFor = (command: AppCommand): string | undefined =>
    logoMenuGroups(ALL, IDLE_UPDATE_STATE)
      .flatMap((group) => group.items)
      .find((item) => item.command === command)?.keys;

  it('shows the two the OS menu shows, and leaves the submenu items to it', () => {
    expect(keysFor('settings')).toBe('mod+,');
    expect(keysFor('quit')).toBe('mod+q');
    expect(keysFor('undo')).toBeUndefined();
    expect(keysFor('close-tab')).toBeUndefined();
  });
});

describe('the descriptor the menu and the application menu share', () => {
  /* The union in `@studio/events` is hand-written, because that package cannot
     import the catalog. This is the only thing that holds the two together. */
  it('names a catalog key for every command, never a sentence of its own', () => {
    for (const command of ALL) {
      expect(Object.hasOwn(en, APP_COMMANDS[command].labelKey)).toBe(true);
    }
  });

  it('names a catalog key for every submenu it opens', () => {
    for (const group of logoMenuGroups(ALL, IDLE_UPDATE_STATE)) {
      if (group.labelKey === undefined) continue;
      expect(Object.hasOwn(en, group.labelKey)).toBe(true);
    }
  });
});

describe('the update row the logo menu draws (ONL-3185)', () => {
  const row = (update: UpdateState) =>
    logoMenuGroups(ALL, update).flatMap((group) => group.items).find((item) => item.command === 'check-for-updates');

  it('says updates are unavailable, and offers no press, on a build that cannot update', () => {
    expect(row({ status: 'unsupported', message: 'Source builds do not update themselves.' }))
      .toEqual({ command: 'check-for-updates', label: 'menu.update.unavailable', percent: 0, isDisabled: true });
  });

  it('offers a check on an idle build', () => {
    expect(row(IDLE_UPDATE_STATE)).toEqual({ command: 'check-for-updates', label: 'menu.update.check', percent: 0 });
  });

  it('names the download and its percent while one runs', () => {
    expect(row({ status: 'downloading', percent: 42 }))
      .toEqual({ command: 'check-for-updates', label: 'menu.update.downloadingPercent', percent: 42, isDisabled: true });
  });

  it('reads the same on both platforms; only the OS menu beside it differs', () => {
    const unsupported: UpdateState = { status: 'unsupported', message: 'Source builds do not update themselves.' };
    const of = (style: 'mac' | 'windows') =>
      logoMenuGroups(ALL, unsupported, style).flatMap((group) => group.items).find((item) => item.command === 'check-for-updates');
    expect(of('windows')).toEqual(of('mac'));
  });
});

describe('the logo menu on Windows (ONL-3127)', () => {
  const items = (style: 'mac' | 'windows') => logoMenuGroups(ALL, IDLE_UPDATE_STATE, style).flatMap((group) => group.items);
  const find = (style: 'mac' | 'windows', command: AppCommand) => items(style).find((item) => item.command === command);

  it('names quitting Exit, with no key beside it', () => {
    expect(find('windows', 'quit')).toEqual({ command: 'quit', label: 'menu.exit' });
  });

  it('drops the chord from the zoom labels, which the OS menu needed', () => {
    expect(find('windows', 'zoom-to-fit')?.label).toBe('menu.app.zoomToFit');
    expect(find('windows', 'zoom-to-selection')?.label).toBe('menu.app.zoomToSelection');
  });

  it('draws the same commands in the same order as on the Mac', () => {
    expect(items('windows').map((item) => item.command)).toEqual(items('mac').map((item) => item.command));
  });

  it('leaves the Mac menu as it was', () => {
    expect(logoMenuGroups(ALL, IDLE_UPDATE_STATE, 'mac')).toEqual(logoMenuGroups(ALL, IDLE_UPDATE_STATE));
    expect(find('mac', 'quit')).toEqual({ command: 'quit', label: 'menu.quit', keys: 'mod+q' });
  });
});
