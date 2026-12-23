import { VStack } from '@astryxdesign/core/Layout';
import type { CanvasNode } from '@studio/events';

import { CanvasModeSwitchSurface } from '../../canvas/CanvasModeSwitch.js';
import { FrameMenuRows, FrameToolbarSurface, type FrameToolbarSurfaceProps } from '../../canvas/frame/FrameToolbar.js';
import type { FrameNodeData } from '../../canvas/model.js';
import { CanvasNodeMenuRows, CanvasShareMenuRows } from '../../canvas/menu/CanvasNodeMenu.js';
import { CanvasPaneMenuRows } from '../../canvas/menu/CanvasPaneMenu.js';
import { canvasMenuItems, type CanvasMenuElement } from '../../canvas/menu/items.js';
import { MENU_PANEL } from '../../menu/surface.js';
import { REGION } from '../../layout.js';
import { noop, type Category, type Story } from './Showroom.js';

const HOME = 'http://localhost:3000/';

const PAGE: FrameNodeData = {
  name: 'Home',
  title: 'Home',
  homeUrl: HOME,
  currentUrl: HOME,
  health: 'live',
  canGoBack: false,
  canGoForward: false,
};

export const TOOLBAR_AT_REST: FrameToolbarSurfaceProps = {
  data: PAGE,
  isAddressOccluded: false,
  compact: false,
  isAccented: false,
  hasControls: false,
  needsRecovery: false,
  refreshNonce: 0,
  edit: { phase: 'resting' },
  isPointerOver: false,
  hasPreview: false,
  onPointerOverChange: noop,
  onBack: noop,
  onForward: noop,
  onRefresh: noop,
  onEditBegin: noop,
  onDraftChange: noop,
  onEditEnd: noop,
  onEditCommit: noop,
  onOpenInNewFrame: noop,
  onOpenExternal: noop,
  onOpenPreview: noop,
  onOpenDevTools: noop,
  onResize: noop,
  onRename: noop,
  onDuplicate: noop,
  onRemove: noop,
};

const SELECTED: Partial<FrameToolbarSurfaceProps> = { isAccented: true, hasControls: true };

function toolbar(state: string, title: string, props: Partial<FrameToolbarSurfaceProps>, width = 520): Story {
  return {
    id: `frame-toolbar-${state}`,
    title,
    render: () => (
      <div style={{ padding: 'var(--spacing-6)', background: 'var(--studio-ground)' }}>
        <div style={{ width }}>
          <FrameToolbarSurface {...TOOLBAR_AT_REST} {...props} />
          <div style={{ height: 72, marginBlockStart: 'var(--spacing-1-5)', background: 'white' }} />
        </div>
      </div>
    ),
  };
}

export const FRAME_TOOLBAR: Category = {
  id: 'frame-toolbar',
  title: 'Frame toolbar',
  stories: [
    toolbar('rest', 'At rest', {}),
    toolbar('hover', 'Pointer over the name', { isPointerOver: true }),
    toolbar('selected', 'Selected', SELECTED),
    toolbar('selected-hover', 'Selected, pointer over the name', { ...SELECTED, isPointerOver: true }),
    toolbar('history', 'Selected, with pages to go back and forward to', { ...SELECTED, data: { ...PAGE, canGoBack: true, canGoForward: true } }),
    toolbar('preview', 'Selected, with Preview', { ...SELECTED, hasPreview: true }),
    toolbar('address', 'A page with no title shows its address', { data: { ...PAGE, title: '', currentUrl: `${HOME}pricing` } }),
    toolbar('editing', 'Editing the address', { ...SELECTED, edit: { phase: 'editing', draft: `${HOME}pricing` } }),
    toolbar('working', 'The agent is working on the Frame', { data: { ...PAGE, working: true } }),
    toolbar('long-name', 'A name longer than the bar', { ...SELECTED, data: { ...PAGE, name: 'Checkout, returning customer with a saved card and a discount code', title: '' } }, 320),
    toolbar('narrow', 'A narrow Frame wraps its name', { ...SELECTED, compact: true, data: { ...PAGE, name: 'Venue tile explorations', title: '' } }, 120),
    toolbar('narrow-recovery', 'A narrow Frame whose page needs a reload', { ...SELECTED, compact: true, needsRecovery: true, data: { ...PAGE, health: 'unreachable' } }, 160),
  ],
};

function menu(id: string, title: string, width: number, rows: React.ReactNode): Story {
  return {
    id: `canvas-menu-${id}`,
    title,
    render: () => <div role="menu" aria-label={title} style={{ ...MENU_PANEL, width }}>{rows}</div>,
  };
}

const PAGES = [{ id: 'explorations', name: 'Explorations' }];

function nodeRows(kinds: readonly CanvasNode['kind'][], element: CanvasMenuElement | null = null, share: React.ReactNode = null): React.JSX.Element {
  const items = canvasMenuItems({ targets: kinds.map((kind, index) => ({ id: `node-${String(index)}`, kind })), movePages: PAGES }, element);
  return <CanvasNodeMenuRows items={items} isMenuOpen share={share} onVerb={noop} onMoveToPage={noop} />;
}

const paneActions = { onPaste: noop, onSelectAll: noop, onAddSection: noop, onAddText: noop, onFit: noop };
const frameActions = { onResize: noop, onRefresh: noop, onOpenExternal: noop, onOpenPreview: noop, onOpenDevTools: noop, onRename: noop, onDuplicate: noop, onRemove: noop };
const shareRows = <CanvasShareMenuRows onShare={noop} onCopyLink={noop} />;

export const CANVAS_MENUS: Category = {
  id: 'menus',
  title: 'Canvas menus',
  stories: [
    menu('frame-more', 'The Frame toolbar’s ⋯ menu', 220, <FrameMenuRows {...frameActions} hasPreview={false} isMenuOpen />),
    menu('frame-more-preview', 'The Frame toolbar’s ⋯ menu, with Preview', 220, <FrameMenuRows {...frameActions} hasPreview isMenuOpen />),
    menu('frame', 'Right-click on a Frame', 200, nodeRows(['browser'], null, shareRows)),
    menu('frame-element', 'Right-click on a Frame with an element picked', 200, nodeRows(['browser'], { component: 'VenueTile', hasDefinition: true }, shareRows)),
    menu('sample', 'Right-click on a Sample', 200, nodeRows(['sample'], null, shareRows)),
    menu('image', 'Right-click on an image', 200, nodeRows(['image'])),
    menu('text', 'Right-click on text', 200, nodeRows(['text'])),
    menu('section', 'Right-click on a Section', 200, nodeRows(['section'])),
    menu('several', 'Right-click on several objects', 200, nodeRows(['browser', 'text'])),
    menu('pane', 'Right-click on the canvas', 220, <CanvasPaneMenuRows {...paneActions} hasDoc hasNodes canAdd hasSections />),
    menu('pane-empty', 'Right-click on an empty canvas', 220, <CanvasPaneMenuRows {...paneActions} hasDoc hasNodes={false} canAdd hasSections />),
    menu('pane-preview', 'Right-click on the canvas in Preview', 220, <CanvasPaneMenuRows {...paneActions} hasDoc hasNodes canAdd={false} hasSections />),
  ],
};

export const MODE_SWITCH: Category = {
  id: 'mode-switch',
  title: 'Design and Preview switch',
  stories: (['design', 'interact'] as const).map((mode) => ({
    id: `canvas-mode-switch-${mode}`,
    title: mode === 'design' ? 'Design' : 'Preview',
    render: () => (
      <VStack align="center" style={{ width: 320, height: REGION.modeBand, background: 'var(--studio-band)' }}>
        <CanvasModeSwitchSurface value={mode} onChange={noop} />
      </VStack>
    ),
  })),
};
