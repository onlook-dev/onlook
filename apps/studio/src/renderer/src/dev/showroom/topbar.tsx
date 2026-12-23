import { useEffect, useRef } from 'react';
import { APP_COMMAND_ORDER, IDLE_UPDATE_STATE, type ChromeSlots, type UpdateState, type WindowControlsEdge } from '@studio/events';
import { TopBarView } from '../../chrome/TopBar.js';
import { UpdatePillView } from '../../chrome/UpdatePill.js';
import { Presence } from '../../chrome/Presence.js';
import { AppMenuView } from '../../chrome/AppMenu.js';
import { appMenuSections } from '../../chrome/appMenuSections.js';
import { helpMenuItems } from '../../rail/helpMenu.js';
import { pillKey } from '@studio/i18n/update';
import { isTargeted, noop, type Gallery } from './Showroom.js';
import { ACCOUNT_MEASUREMENTS, row } from '@studio/git-ui/measurement-fixtures';
import { GIT_PILL_SHIPPED_DEFAULTS } from '@studio/events';

const ONBOARDING_SLOTS: ChromeSlots = { blendsIntoScreen: true };

/** The ground below the band, so the seam between them is what the still shows. */
const SCREEN_BELOW = 96;

function Band({ slots, isHome, update = IDLE_UPDATE_STATE, interaction, isWindowFocused = true, updateInteraction = false, gitInteraction = false, windowControls = 'leading', canGoBack = false, openAppMenu }: {
  slots: ChromeSlots;
  canGoBack?: boolean;
  isHome: boolean;
  update?: UpdateState;
  interaction?: 'hover' | 'focus';
  isWindowFocused?: boolean;
  updateInteraction?: boolean;
  gitInteraction?: boolean;
  windowControls?: WindowControlsEdge;
  /** The story whose own page opens the app menu; a gallery of open menus would stack them. */
  openAppMenu?: { story: string; isRowFocused?: true };
}): React.JSX.Element {
  const host = useRef<HTMLDivElement>(null);
  // Primitives, not the `openAppMenu` object: a fresh object each render re-runs the effect, and its second click shuts the menu the still is of.
  const menuStory = openAppMenu?.story;
  const isMenuRowFocused = openAppMenu?.isRowFocused;
  useEffect(() => {
    const button = host.current?.querySelector<HTMLButtonElement>(gitInteraction ? '[data-testid="topbar-git-status"] button' : updateInteraction ? '[data-testid="topbar-update"]' : '[data-testid="topbar-folder"]');
    if (interaction === 'focus') button?.focus();
    if (interaction === 'hover') button?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    if (menuStory === undefined || !isTargeted(menuStory)) return;
    // Clicked, not forced open: only the library's own handler puts the menu in the top layer, which is outside this host.
    host.current?.querySelector<HTMLButtonElement>('[data-testid="app-menu-button"]')?.click();
    if (isMenuRowFocused !== true) return;
    // Two frames: the menu lands on its first row in the frame after it opens, and this moves on from there.
    let settle = requestAnimationFrame(() => {
      settle = requestAnimationFrame(() => {
        // The keydown first: `:focus-visible` follows the keyboard, and a bare `focus()` draws no ring.
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
        document.querySelector<HTMLElement>('[data-testid="app-menu-item"][data-value="check-for-updates"]')?.focus();
      });
    });
    return () => cancelAnimationFrame(settle);
  }, [interaction, updateInteraction, gitInteraction, menuStory, isMenuRowFocused]);
  return <div ref={host} style={{ width: 700 }}>
    <TopBarView
      update={<Presence isShown={pillKey(update) !== null} gap={12}><UpdatePillView state={update} onRestart={noop} onRetry={noop} isRestarting={update.restarting} /></Presence>}
      appMenu={<AppMenuView sections={appMenuSections(APP_COMMAND_ORDER, helpMenuItems(), slots.rails !== undefined, update)} onCommand={noop} onHelp={noop} />}
      tabs={isHome ? [] : [{ id: 'project', name: 'Website' }]}
      activeTabId={isHome ? 'home' : 'project'}
      canCreate={!isHome}
      isHome={isHome}
      isWindowFocused={isWindowFocused}
      windowControls={windowControls}
      canGoBack={canGoBack}
      slots={slots}
      onSelectTab={noop}
      onCloseTab={noop}
      onNewTab={noop}
      onRenameTab={noop}
      onReloadTab={noop}
      onFolder={noop}
      onToggleRail={noop}
      onGitAction={noop}
      onGitPick={noop}
    />
    <div style={{ height: SCREEN_BELOW, background: 'var(--studio-ground)' }} />
  </div>;
}

/** Windows draws the app menu in place of the OS menu, so its update row is the row a Windows user reads (ONL-3185). */
const APP_MENU_STILLS: Array<{ id: string; title: string; update: UpdateState; isRowFocused?: true }> = [
  { id: 'app-menu-unsupported', title: 'Updates unavailable on this build', update: { status: 'unsupported', message: 'Source builds do not update themselves.' } },
  { id: 'app-menu-idle', title: 'A check is offered', update: { status: 'idle' } },
  { id: 'app-menu-idle-focus', title: 'A check is offered · focus', update: { status: 'idle' }, isRowFocused: true },
  { id: 'app-menu-checking', title: 'Checking', update: { status: 'checking', requested: true } },
  { id: 'app-menu-up-to-date', title: 'Up to date', update: { status: 'up-to-date', requested: true } },
  { id: 'app-menu-available', title: 'An update was found', update: { status: 'available', version: '0.4.2' } },
  { id: 'app-menu-downloading', title: 'Downloading', update: { status: 'downloading', percent: 42, version: '0.4.2' } },
  { id: 'app-menu-downloaded', title: 'Downloaded', update: { status: 'downloaded', version: '0.4.2' } },
  { id: 'app-menu-error', title: 'The last check failed', update: { status: 'error', message: 'download interrupted' } },
];

/** The menu opens over the page below the band, so the still needs the room it takes. */
const MENU_ROOM = 420;

function AppMenuStill({ still }: { still: (typeof APP_MENU_STILLS)[number] }): React.JSX.Element {
  return (
    <div style={{ height: MENU_ROOM }}>
      <Band
        slots={{ showFolder: true, rails: { left: false, right: false } }}
        isHome={false}
        windowControls="trailing"
        update={still.update}
        openAppMenu={{ story: still.id, ...(still.isRowFocused === undefined ? {} : { isRowFocused: still.isRowFocused }) }}
      />
    </div>
  );
}

export const TOPBAR_GALLERY: Gallery = {
  id: 'topbar',
  title: 'Onboarding window bar',
  subtitle: 'Select one state to inspect the real window-bar component over the screen below it.',
  categories: [
    {
      id: 'github-connection', title: 'GitHub connection',
      stories: Object.entries(ACCOUNT_MEASUREMENTS).flatMap(([name, measurement]) =>
        (['default', 'hover', 'focus'] as const).map((state) => ({
          id: `github-${name}-${state}`, title: `${name} · ${state}`,
          render: () => <Band isHome={false} gitInteraction interaction={state === 'default' ? undefined : state} slots={{
            showFolder: true, rails: { left: false, right: false },
            git: { row: row(measurement), defaults: GIT_PILL_SHIPPED_DEFAULTS, isWorking: false, canSubmit: name !== 'disconnected' },
          }} />,
        }))),
    },
    {
      id: 'authorization-denied', title: 'Update · administrator access',
      stories: [{ id: 'topbar-gallery-authorization-denied', title: 'Updates paused', render: () => <Band slots={ONBOARDING_SLOTS} isHome update={{ status: 'error', message: 'UPDATE_AUTHORIZATION_DENIED' }} /> }],
    },
    ...(['hover', 'focus'] as const).map((interaction) => ({
      id: `authorization-denied-${interaction}`, title: `Update retry · ${interaction}`,
      stories: [{ id: `topbar-gallery-authorization-denied-${interaction}`, title: 'Retry update', render: () => <Band slots={ONBOARDING_SLOTS} isHome update={{ status: 'error', message: 'UPDATE_AUTHORIZATION_DENIED' }} interaction={interaction} updateInteraction /> }],
    })),
    {
      id: 'disk-full', title: 'Update · disk full',
      stories: [{ id: 'topbar-gallery-disk-full', title: 'Free space before updating', render: () => <Band slots={ONBOARDING_SLOTS} isHome update={{ status: 'error', message: 'No space left on device' }} /> }],
    },
    {
      id: 'windows', title: 'Windows · caption buttons over the band',
      stories: [
        { id: 'windows-editor', title: 'Canvas', render: () => <Band slots={{ showFolder: true, rails: { left: false, right: false } }} isHome={false} windowControls="trailing" /> },
        { id: 'windows-hover', title: 'Projects hover', render: () => <Band slots={{ showFolder: true }} isHome={false} windowControls="trailing" interaction="hover" /> },
        { id: 'windows-focus', title: 'Projects focus', render: () => <Band slots={{ showFolder: true }} isHome={false} windowControls="trailing" interaction="focus" /> },
        { id: 'windows-unfocused', title: 'Window unfocused', render: () => <Band slots={{ showFolder: true }} isHome={false} windowControls="trailing" isWindowFocused={false} /> },
        { id: 'windows-selected', title: 'Projects selected', render: () => <Band slots={{ showFolder: true }} isHome windowControls="trailing" /> },
        { id: 'windows-disabled', title: 'Switching Project', render: () => <Band slots={{ showFolder: false }} isHome={false} windowControls="trailing" /> },
        { id: 'windows-error', title: 'Update error', render: () => <Band slots={ONBOARDING_SLOTS} isHome windowControls="trailing" update={{ status: 'error' }} /> },
        { id: 'windows-empty', title: 'Onboarding', render: () => <Band slots={ONBOARDING_SLOTS} isHome windowControls="trailing" /> },
      ],
    },
    {
      id: 'app-menu', title: 'Windows · the app menu’s update row',
      stories: APP_MENU_STILLS.map((still) => ({
        id: still.id, title: still.title, wide: true,
        render: () => <AppMenuStill still={still} />,
      })),
    },
    {
      id: 'preview-band', title: 'Band · a Preview in front',
      stories: [
        { id: 'preview-band-cluster', title: 'Folder and a live back arrow, both toggles inert', render: () => <Band slots={{ showFolder: true }} isHome={false} canGoBack /> },
      ],
    },
    {
      id: 'restarting', title: 'Restart to update · restarting',
      stories: [{ id: 'topbar-gallery-restarting', title: 'Contrasting spinner on the update pill', render: () => <Band slots={ONBOARDING_SLOTS} isHome update={{ status: 'downloaded', restarting: true }} /> }],
    },
    ...(['hover', 'focus'] as const).map((interaction) => ({
      id: `update-${interaction}`, title: `Restart to update · ${interaction}`,
      stories: [{ id: `topbar-gallery-update-${interaction}`, title: 'Restart control', render: () => <Band slots={ONBOARDING_SLOTS} isHome update={{ status: 'downloaded' }} interaction={interaction} updateInteraction /> }],
    })),
    ...([
      { id: 'idle', update: { status: 'idle' } },
      { id: 'background-checking', update: { status: 'checking' } },
      { id: 'background-up-to-date', update: { status: 'up-to-date' } },
      { id: 'checking', update: { status: 'checking', requested: true } },
      { id: 'up-to-date', update: { status: 'up-to-date', requested: true } },
      { id: 'available', update: { status: 'available' } },
      { id: 'downloading', update: { status: 'downloading' } },
      { id: 'downloaded', update: { status: 'downloaded' } },
      { id: 'error', update: { status: 'error' } },
    ] satisfies Array<{ id: string; update: UpdateState }>).map(({ id, update }) => ({
      id,
      title: `Onboarding · ${id}`,
      stories: [{
        id: `topbar-gallery-${id}`,
        title: 'No project controls, band joins the page',
        render: () => <Band slots={ONBOARDING_SLOTS} isHome update={{ ...update, version: '0.4.2', percent: 42 }} />,
      }],
    })),
    {
      id: 'unfocused', title: 'Onboarding · window blurred',
      stories: [{ id: 'topbar-gallery-unfocused', title: 'Stand-in traffic lights over the page ground', render: () => <Band slots={ONBOARDING_SLOTS} isHome isWindowFocused={false} /> }],
    },
    {
      id: 'projects', title: 'Projects Screen',
      stories: [{ id: 'topbar-gallery-projects', title: 'Selected Projects control', render: () => <Band slots={{ showFolder: true }} isHome /> }],
    },
    {
      id: 'editor', title: 'Canvas Screen',
      stories: [{ id: 'topbar-gallery-editor', title: 'Projects and rail controls', render: () => <Band slots={{ showFolder: true, rails: { left: false, right: false } }} isHome={false} /> }],
    },
    {
      id: 'switching', title: 'Switching Project',
      stories: [{ id: 'topbar-gallery-switching', title: 'Projects control stays inert', render: () => <Band slots={{ showFolder: false, rails: { left: false, right: false } }} isHome={false} /> }],
    },
    ...(['hover', 'focus'] as const).map((interaction) => ({
      id: interaction, title: `Editor · ${interaction}`,
      stories: [{ id: `topbar-gallery-${interaction}`, title: 'Projects control', render: () => <Band slots={{ showFolder: true, rails: { left: false, right: false } }} isHome={false} interaction={interaction} /> }],
    })),
  ],
};
