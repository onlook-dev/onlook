import { APP_COMMAND_ORDER } from '@studio/events';

import { MENU_PANEL } from '../../menu/surface.js';
import type { HelpMenuItem } from '../../rail/helpMenu.js';
import { HelpMenuRows } from '../../rail/helpMenuRows.js';
import { LogoMenuRows } from '../../rail/LogoMenu.js';
import { logoMenuGroups, type LogoMenuStyle } from '../../rail/logoMenuItems.js';
import { DropLine } from '../../reorder/DropLine.js';
import { DesignRowView, DesignsListView, RowCaretView, type DesignRowViewProps } from '../../sidebar/DesignsList.js';
import { PageRow, PagesListView, type PageRowProps } from '../../sidebar/PagesList.js';
import { ProjectTitleView, type ProjectTitleViewProps } from '../../sidebar/Sidebar.js';
import { noop, type Category, type Story } from './Showroom.js';

const PANEL = { width: 259, display: 'flex', flexDirection: 'column', background: 'var(--color-background-surface)' } as const;

const DESIGN: DesignRowViewProps = {
  id: 'design',
  facts: { kind: 'browser', name: 'Checkout' },
  label: 'Checkout',
  isSelected: false,
  isWorking: false,
  phase: 0,
  depth: 0,
  reservesCaret: false,
  isHighlighted: false,
  isFocused: false,
  isRenaming: false,
  isArriving: false,
  onSelect: noop,
  onBeginRename: noop,
  onHoverChange: noop,
  onCommitRename: noop,
  onCancelRename: noop,
};

function design(state: string, title: string, props: Partial<DesignRowViewProps>): Story {
  return { id: `design-row-${state}`, title, render: () => <div style={PANEL}><DesignRowView {...DESIGN} {...props} /></div> };
}

type Tree = { label: string; row?: Partial<DesignRowViewProps>; isOpen?: boolean; drop?: 'before' | 'after' };

const TREE: readonly Tree[] = [
  { label: 'Pricing', row: { facts: { kind: 'sample', name: '', title: 'Pricing', sampleId: 'pricing' } } },
  { label: 'Checkout flow', row: { facts: { kind: 'section', name: 'Checkout flow' } }, isOpen: true },
  { label: 'Cart', row: { depth: 1 } },
  { label: 'Payment', row: { depth: 1, isSelected: true } },
  { label: 'Archive', row: { facts: { kind: 'section', name: 'Archive' } }, isOpen: false },
  { label: 'hero-shot@2x.png', row: { facts: { kind: 'image', name: 'hero-shot@2x.png' } } },
  { label: 'Calmer, please', row: { facts: { kind: 'text', name: '', text: 'Calmer, please' } } },
];

function designList(state: string, title: string, rows: readonly Tree[]): Story {
  return {
    id: `designs-list-${state}`,
    title,
    render: () => (
      <div style={{ ...PANEL, height: 280 }}>
        <DesignsListView isEmpty={false}>
          {rows.map(({ label, row = {}, isOpen, drop }, index) => (
            <div key={label} style={{ position: 'relative' }}>
              <DesignRowView {...DESIGN} id={label} label={label} phase={index} reservesCaret {...row} />
              {isOpen !== undefined && <RowCaretView isOpen={isOpen} depth={0} isSelected={false} isHighlighted={false} onToggle={noop} onHoverChange={noop} />}
              {drop !== undefined && <DropLine edge={drop} isAtListEnd />}
            </div>
          ))}
        </DesignsListView>
      </div>
    ),
  };
}

export const DESIGN_ROWS: Category = {
  id: 'design-rows',
  title: 'Design rows',
  stories: [
    design('rest', 'At rest', {}),
    design('selected', 'Selected', { isSelected: true }),
    design('focused', 'An element is picked inside its Frame', { isFocused: true }),
    design('working', 'The agent is working on it', { isWorking: true }),
    design('selected-working', 'Selected while the agent works on it', { isSelected: true, isWorking: true }),
    design('renaming', 'Renaming', { isRenaming: true }),
    design('long', 'A name longer than the row', { label: 'Checkout, returning customer with a saved card and a discount code' }),
    designList('tree', 'Every kind of object, with an open and a closed Section', TREE),
    designList('drop', 'Dragging a row to the end of the list', TREE.map((row, index) => (index === TREE.length - 1 ? { ...row, drop: 'after' } : row))),
  ],
};

const PAGE: PageRowProps = {
  facts: { id: 'page', name: 'Checkout', order: 0, isDivider: false, isCurrent: false, isWorking: false },
  isRenaming: false,
  phase: 0,
  onSelect: noop,
  onBeginRename: noop,
  onCommitRename: noop,
  onCancelRename: noop,
  onWarm: noop,
};

function pageList(state: string, title: string, pages: readonly (Partial<PageRowProps['facts']> & { isRenaming?: boolean })[]): Story {
  return {
    id: `pages-list-${state}`,
    title,
    render: () => (
      <div style={PANEL}>
        <PagesListView onAdd={noop}>
          {pages.map(({ isRenaming = false, ...facts }, index) => (
            <PageRow key={index} {...PAGE} phase={index} isRenaming={isRenaming} facts={{ ...PAGE.facts, order: index, ...facts }} />
          ))}
        </PagesListView>
      </div>
    ),
  };
}

export const PAGE_ROWS: Category = {
  id: 'page-rows',
  title: 'Page rows',
  stories: [
    pageList('one', 'One page', [{ name: 'Canvas', isCurrent: true }]),
    pageList('several', 'Several pages with a divider, one with the agent on it', [
      { name: 'Canvas', isCurrent: true }, { name: 'Checkout', isWorking: true }, { name: '', isDivider: true }, { name: 'Old explorations' },
    ]),
    pageList('renaming', 'Renaming a page', [{ name: 'Canvas', isCurrent: true }, { name: 'Checkout', isRenaming: true }]),
  ],
};

function projectTitle(state: string, title: string, props: Partial<ProjectTitleViewProps>): Story {
  return {
    id: `project-title-${state}`,
    title,
    render: () => (
      <div style={PANEL}>
        <ProjectTitleView title="Garden" displayTitle="Garden" isRenaming={false} onBeginRename={noop} onCommitRename={noop} onCancelRename={noop} {...props} />
      </div>
    ),
  };
}

const BRANCH = { name: 'onlook/garden', detail: 'A copy of garden, from main' };

export const PROJECT_TITLE: Category = {
  id: 'project-title',
  title: 'Project title',
  stories: [
    projectTitle('branch', 'A Project and its branch', { branch: BRANCH }),
    projectTitle('no-branch', 'A folder with no branch', {}),
    projectTitle('renaming', 'Renaming the Project', { branch: BRANCH, isRenaming: true }),
    projectTitle('long', 'A long name and a long branch', { displayTitle: 'Garden planner for shared allotments', branch: { ...BRANCH, name: 'onlook/garden-planner-for-shared-allotments' } }),
    projectTitle('none', 'Before a Project opens', { title: undefined, displayTitle: undefined }),
  ],
};

function menu(id: string, title: string, rows: React.ReactNode): Story {
  return { id: `rail-menu-${id}`, title, render: () => <div role="menu" aria-label={title} style={{ ...MENU_PANEL, width: 'fit-content' }}>{rows}</div> };
}

const logoMenu = (keyStyle: LogoMenuStyle): React.JSX.Element => (
  <LogoMenuRows groups={logoMenuGroups(APP_COMMAND_ORDER, keyStyle)} isOpen keyStyle={keyStyle} onChoose={noop} />
);

const HELP: readonly HelpMenuItem[] = [
  { action: 'docs', label: 'account.docs' },
  { action: 'reportIssue', label: 'rail.help.reportIssue' },
  { action: 'requestFeature', label: 'rail.help.requestFeature' },
  { action: 'shortcuts', label: 'rail.help.shortcuts' },
  { action: 'tour', label: 'rail.help.tour' },
  { action: 'settings', label: 'settings.nav' },
];

export const RAIL_MENUS: Category = {
  id: 'rail-menus',
  title: 'Rail menus',
  stories: [
    menu('logo', 'The Onlook menu', logoMenu('mac')),
    menu('logo-windows', 'The Onlook menu on Windows', logoMenu('windows')),
    menu('help', 'Help', <HelpMenuRows items={HELP} onChoose={noop} />),
  ],
};
