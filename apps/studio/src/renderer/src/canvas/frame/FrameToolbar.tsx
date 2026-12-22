import { memo, useEffect, useState, type RefObject } from 'react';
import type { WebviewTag } from 'electron';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { HStack } from '@astryxdesign/core/Layout';
import { Tooltip } from '@astryxdesign/core/Tooltip';
import { Text } from '@astryxdesign/core/Text';
import { DropdownMenu, DropdownMenuItem } from '@astryxdesign/core/DropdownMenu';
import { Divider } from '@astryxdesign/core/Divider';
import { ShimmerText } from '@studio/chat-ui';
import { Submenu } from '../../menu/Submenu.jsx';
import { t } from '@studio/i18n';
import { useFlag } from '../../flags/store.js';
import { studio } from '../../bridge.js';
import type { AddressEdit } from '../../address.js';
import { ignoreRefusal } from '../../refusal.js';
import { MENU_SURFACE, MenuKeyHint } from '../../menu/surface.js';
import { shortcutGlyph } from '../../shortcuts/glyphs.js';
import { normalizeDevUrl } from '@studio/events';
import type { FrameNodeData } from '../model.js';
import { useCanvasStore } from '../store.js';
import { FRAME_PRESETS, presetDimensions, type FramePreset } from './presets.js';
import { CHROME_WRAP_HEIGHT, chromeBarHeight, labelAddress, leadingControlSurplus, restingLabel } from './geometry.js';
import {
  BackIcon,
  ForwardIcon,
  MoreIcon,
  OpenExternalIcon,
  PlusIcon,
  ReloadIcon,
  PlayGlyph,
} from '../../icons/glyphs.js';
import '../canvas.css';

interface FrameToolbarLook {
  data: FrameNodeData;
  isAddressOccluded: boolean;
  compact: boolean;
  prefersFrameName?: boolean;
  below?: boolean;
  wrapsName?: boolean;
  /** The ring's own emphasis, so the URL takes the accent whenever the border does. */
  isAccented: boolean;
  /** Only the one selected frame carries controls; the rest show their name. */
  hasControls: boolean;
  /** A frame showing a recovery cover keeps Reload at every zoom: its cover runs out of room for a button of its own (ONL-3415). */
  needsRecovery: boolean;
  onRefresh: (bypassCache: boolean) => void;
  refreshNonce: number;
}

interface FrameToolbarProps extends FrameToolbarLook {
  frameId: string;
  webviewRef: RefObject<WebviewTag | null>;
  /** Stable, or the memo below stops holding: the node keeps the bar while the address is open (ONL-3413). */
  onAddressEditChange: (isEditing: boolean) => void;
}

interface FrameMenuRowsProps {
  hasPreview: boolean;
  /** Closing the menu closes the flyout inside it. */
  isMenuOpen: boolean;
  onResize: (preset: FramePreset) => void;
  onRefresh: (bypassCache: boolean) => void;
  onOpenExternal: () => void;
  onOpenPreview: () => void;
  onOpenDevTools: () => void;
  onRename: () => void;
  onDuplicate: () => void;
  onRemove: () => void;
}

export interface FrameToolbarSurfaceProps extends FrameToolbarLook, Omit<FrameMenuRowsProps, 'isMenuOpen'> {
  edit: AddressEdit;
  isPointerOver: boolean;
  onPointerOverChange: (isPointerOver: boolean) => void;
  onBack: () => void;
  onForward: () => void;
  onEditBegin: () => void;
  onDraftChange: (draft: string) => void;
  onEditEnd: () => void;
  onEditCommit: () => void;
  onOpenInNewFrame: () => void;
}

const RESTING: AddressEdit = { phase: 'resting' };

export const NAV_CONTROL = {
  height: 'var(--spacing-6)',
  width: 'var(--spacing-6)',
  // Without it `IconButton` re-inflates the box to its own `--size-element-*`.
  minWidth: 'var(--spacing-6)',
  padding: 0,
} as const;

const GLYPH_14 = { width: 14, height: 14 } as const;

// Opaque, superseding the design's translucent white: the editing input read see-through over frame content (ONL-2046).
const ADDRESS_FILL = 'var(--color-background-gray)';

const ADDRESS_HEIGHT = 23;

/** The ring's accent lifted toward white: text on the dark canvas reads thinner than the line beside it. */
const ACCENT_LABEL = 'color-mix(in oklch, var(--color-accent), white 25%)';

// Hidden, not unmounted: the groups still hold their width, so the name stays centred on the frame.
const HIDDEN_GROUP = { visibility: 'hidden' } as const;

// Symmetric and applied at rest too, so the URL does not move when the `↗` appears.
const URL_RESERVE = 'var(--spacing-5)';
const TOOLTIP_KEY = { color: 'var(--color-text-gray)' } as const;

// The memo is load-bearing: `FrameNode` re-renders every frame on each zoom tick, and a prop rebuilt per render brings the crawl back.
export const FrameToolbar = memo(function FrameToolbar({
  frameId,
  webviewRef,
  onAddressEditChange,
  ...look
}: FrameToolbarProps): React.JSX.Element {
  const { data } = look;
  const name = shownName(look);
  const removeFrame = useCanvasStore((state) => state.removeFrame);
  const commitAddress = useCanvasStore((state) => state.commitAddress);
  const resizeFrame = useCanvasStore((state) => state.resizeFrame);
  const duplicateFrame = useCanvasStore((state) => state.duplicateFrame);
  const openInNewFrame = useCanvasStore((state) => state.openInNewFrame);
  const beginRename = useCanvasStore((state) => state.beginRename);
  const previewEnabled = useFlag('preview-window');

  const [edit, setEdit] = useState<AddressEdit>(RESTING);
  const [isPointerOver, setIsPointerOver] = useState(false);

  // The bar unmounts under the Frame it would cover, which abandons an edit nobody ended.
  useEffect(() => () => { onAddressEditChange(false); }, [onAddressEditChange]);

  function withWebview(fn: (view: WebviewTag) => void): boolean {
    const view = webviewRef.current;
    if (!view) return false;
    try {
      fn(view);
      return true;
    } catch {
      // The guest is not attached yet, or is gone.
      return false;
    }
  }

  function beginEdit(): void {
    setEdit({ phase: 'editing', draft: data.currentUrl });
    onAddressEditChange(true);
  }

  function endEdit(): void {
    setEdit(RESTING);
    onAddressEditChange(false);
  }

  /** `null` keeps the field open with what was typed: reverting an unparseable address reads as the app ignoring the user. */
  function typedUrl(): string | null {
    return edit.phase === 'editing' ? normalizeDevUrl(edit.draft) : null;
  }

  function commitEdit(): void {
    const url = typedUrl();
    if (url === null) return;
    // The navigation goes through the store's request, never `loadURL` on the guest, so one field answers where the frame is pointed (ONL-1941).
    commitAddress(frameId, url);
    endEdit();
  }

  function commitToNewFrame(): void {
    const url = typedUrl();
    if (url === null) return;
    openInNewFrame(frameId, url);
    endEdit();
  }

  function openExternal(): void {
    window.open(data.currentUrl, '_blank');
  }

  function openPreview(): void {
    withWebview(view => {
      void studio().openPreview({ webContentsId: view.getWebContentsId(), name: name || data.title || labelAddress(data.currentUrl) })
        .catch(ignoreRefusal('frame', 'openPreview'));
    });
  }

  return (
    <FrameToolbarSurface
      {...look}
      edit={edit}
      isPointerOver={isPointerOver}
      hasPreview={previewEnabled}
      onPointerOverChange={setIsPointerOver}
      onBack={() => { withWebview((view) => { view.goBack(); }); }}
      onForward={() => { withWebview((view) => { view.goForward(); }); }}
      onEditBegin={beginEdit}
      onDraftChange={(draft) => { setEdit((previous) => previous.phase === 'editing' ? { phase: 'editing', draft } : previous); }}
      onEditEnd={endEdit}
      onEditCommit={commitEdit}
      onOpenInNewFrame={commitToNewFrame}
      onOpenExternal={openExternal}
      onOpenPreview={openPreview}
      onOpenDevTools={() => { withWebview((view) => { view.openDevTools(); }); }}
      onResize={(preset) => { resizeFrame(frameId, preset.width, preset.height); }}
      onRename={() => { beginRename(frameId); }}
      onDuplicate={() => { duplicateFrame(frameId); }}
      onRemove={() => { removeFrame(frameId); }}
    />
  );
});

function shownName({ data, compact, prefersFrameName = compact, below }: FrameToolbarLook): string {
  return restingLabel(data, prefersFrameName || below === true);
}

export function FrameToolbarSurface(props: FrameToolbarSurfaceProps): React.JSX.Element {
  const {
    data, isAddressOccluded, compact, prefersFrameName = compact, isAccented, hasControls, needsRecovery, refreshNonce,
    edit, isPointerOver, hasPreview,
    onPointerOverChange, onBack, onForward, onRefresh, onEditBegin, onDraftChange, onEditEnd, onEditCommit, onOpenInNewFrame, onOpenExternal, onOpenPreview,
    onOpenDevTools, onResize, onRename, onDuplicate, onRemove,
  } = props;
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const isEditing = edit.phase === 'editing';
  const restingText = shownName(props);
  const wrapsName = props.wrapsName ?? (compact && restingText !== '');
  // A name needs no room held for a URL's front ellipsis, so a narrow Frame spends it on the name (ONL-3650).
  const labelInset = prefersFrameName ? 'var(--spacing-1)' : URL_RESERVE;
  const isHovered = isPointerOver && !isEditing;

  return (
    <HStack
      gap={2}
      vAlign="center"
      width="100%"
      height={chromeBarHeight(wrapsName)}
      aria-label={t('frame.label', { url: data.currentUrl })}
      data-testid="frame-toolbar"
    >
      {(!compact || (hasControls && needsRecovery)) && (
        <HStack vAlign="center" gap={0} className="nodrag" style={{ flex: compact ? '0 0 auto' : '1 1 0', ...(hasControls ? {} : HIDDEN_GROUP) }}>
          {/* Back/forward render only with history; a disabled ghost was noise. */}
          {!compact && data.canGoBack && (
            <IconButton
              label={t('frame.nav.back')}
              tooltip={t('frame.nav.back')}
              variant="ghost"
              size="sm"
              className="frame-nav-control"
              style={NAV_CONTROL}
              icon={<Icon icon={BackIcon} size="sm" color="inherit" />}
              data-testid="frame-back"
              onClick={onBack}
            />
          )}
          {!compact && data.canGoForward && (
            <IconButton
              label={t('frame.nav.forward')}
              tooltip={t('frame.nav.forward')}
              variant="ghost"
              size="sm"
              className="frame-nav-control"
              style={NAV_CONTROL}
              icon={<Icon icon={ForwardIcon} size="sm" color="inherit" />}
              data-testid="frame-forward"
              onClick={onForward}
            />
          )}
          <Tooltip content={<HStack gap={2} vAlign="center"><span>{t('frame.nav.reload')}</span><span style={TOOLTIP_KEY}>{shortcutGlyph('canvas.reload-frames')}</span></HStack>}>
          <IconButton
            label={t('frame.nav.reload')}
            variant="ghost"
            size="sm"
            className="frame-nav-control"
            style={NAV_CONTROL}
            icon={
              <Icon
                // A fresh `key` per refresh re-runs the animation; toggling the class alone does not.
                key={refreshNonce}
                icon={ReloadIcon}
                size="sm"
                color="inherit"
                {...(refreshNonce > 0 ? { className: 'frame-reload-turn' } : {})}
              />
            }
            data-testid="frame-reload"
            onClick={() => {
              onRefresh(false);
            }}
          />
          </Tooltip>
        </HStack>
      )}

      {/* `nodrag` only while editing: every other control carries it, so an unconditional one leaves the bar with no draggable surface; editing needs it because d3-drag takes the mousedown meant for the caret (ONL-1898). */}
      <HStack
        justify={isEditing ? 'start' : 'center'}
        vAlign="center"
        className={isEditing ? 'nodrag frame-address editing' : 'frame-address'}
        style={{
          flex: '1 1 auto',
          width: '100%',
          minWidth: 0,
          position: 'relative',
          ...(compact ? { marginInline: 'calc(-1 * var(--border-width))' } : {}),
          // The cursor is on `.frame-address` in styles.css; an inline one would beat the drag-from-pill `grabbing` rule.
          borderRadius: 'var(--radius-full)',
          background: isEditing || isHovered ? ADDRESS_FILL : undefined,
          height: wrapsName && !isEditing ? CHROME_WRAP_HEIGHT : ADDRESS_HEIGHT,
          paddingBlock: wrapsName && !isEditing ? 0 : 'var(--spacing-1)',
          paddingInlineStart: isEditing ? 'var(--spacing-2)' : 'var(--spacing-1)',
          paddingInlineEnd: 'var(--spacing-1)',
          // Under the mode switch the pill slides beneath the frosted band and loses its hit target; it is not hidden (ONL-1904).
          ...(isAddressOccluded ? { pointerEvents: 'none' as const } : {}),
        }}
        data-testid="frame-url"
        data-state={
          isAddressOccluded ? 'occluded' : isEditing ? 'editing' : isHovered ? 'hover' : 'default'
        }
        onMouseEnter={() => {
          onPointerOverChange(true);
        }}
        onMouseLeave={() => {
          onPointerOverChange(false);
        }}
        // One click falls through to React Flow and selects the frame; the second opens the field.
        onDoubleClick={isEditing ? undefined : onEditBegin}
      >
        {edit.phase === 'editing' ? (
          <>
            {/* A native input, not `TextInput`: the pill is the field container, and `TextInput` brings its own border, background and 28px height — a field inside a field. */}
            <input
              aria-label={t('frame.url.label')}
              value={edit.draft}
              autoFocus
              onFocus={(event) => event.currentTarget.select()}
              style={{ ...INPUT_STYLE, paddingInlineEnd: URL_RESERVE }}
              onChange={(event) => { onDraftChange(event.target.value); }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') onEditCommit();
                if (event.key === 'Escape') onEditEnd();
              }}
              // Blur abandons, never commits: a commit on blur retargets the frame on a stray click elsewhere.
              onBlur={onEditEnd}
              data-testid="frame-url-input"
            />
            <IconButton
              label={t('frame.url.openInNewFrame')}
              tooltip={t('frame.url.openInNewFrame')}
              variant="ghost"
              size="sm"
              className="nodrag"
              style={OPEN_EXTERNAL_CONTROL}
              icon={<Icon icon={PlusIcon} size="sm" color="primary" style={GLYPH_14} />}
              data-testid="frame-open-in-new"
              // The input's blur abandons the draft and unmounts this button before its click fires.
              onMouseDown={(event) => {
                event.preventDefault();
              }}
              onClick={onOpenInNewFrame}
            />
          </>
        ) : (
          <>
            <ShimmerText
              isActive={data.working === true}
              size="sm"
              color={isAccented ? 'inherit' : isHovered ? 'primary' : 'secondary'}
              {...(isAccented ? { base: ACCENT_LABEL } : {})}
              maxLines={wrapsName ? 2 : 1}
              // The truncation `title` dumped a URL's whole query string over the page.
              hasTruncateTooltip={false}
              // Front ellipsis for a URL: `rtl` on the clipping box plus the LTR isolate inside, which keeps the URL's punctuation in order; `unicode-bidi: plaintext` reverts to LTR off the `l` of `localhost`. A title ellipsizes at its end.
              style={{
                minWidth: 0,
                // `maxLines` brings its own `break-word`, over the Japanese rule in `styles.css`: a name wider than the line is clipped, never broken (ONL-3650, ONL-3139).
                ...(wrapsName ? { lineHeight: '16px', textAlign: 'center' as const, wordBreak: 'auto-phrase' as const, overflowWrap: 'normal' as const } : {}),
                ...(isAccented ? { color: ACCENT_LABEL } : {}),
                paddingLeft: labelInset,
                // Physical, not logical: a URL's clipping box is `rtl`.
                paddingRight: compact ? labelInset : centringRightInset(data, labelInset),
                ...(restingText === '' ? { direction: 'rtl' as const, textAlign: 'left' as const } : {}),
              }}
            >
              <span title={restingLabel(data) || undefined} style={{ direction: 'ltr', unicodeBidi: 'isolate' }}>
                {restingText === '' ? labelAddress(data.currentUrl) : restingText}
              </span>
            </ShimmerText>
            {isHovered && !compact && hasControls && (
              <IconButton
                label={t('frame.menu.openExternal')}
                tooltip={t('frame.menu.openExternal')}
                variant="ghost"
                size="sm"
                className="nodrag"
                style={OPEN_EXTERNAL_CONTROL}
                icon={<Icon icon={OpenExternalIcon} size="sm" color="primary" style={GLYPH_14} />}
                data-testid="frame-open-external"
                onClick={(event) => {
                  // The pill around this button opens the field on click (ONL-1898).
                  event.stopPropagation();
                  onOpenExternal();
                }}
              />
            )}
          </>
        )}
      </HStack>

      {!compact && (
        <HStack className="nodrag" justify="end" style={{ flex: '1 1 0', ...(hasControls ? {} : HIDDEN_GROUP) }}>
          {hasPreview && <IconButton label={t('frame.preview.title')} tooltip={t('frame.preview.title')} variant="ghost" size="sm"
            className="frame-nav-control" style={NAV_CONTROL} data-testid="frame-preview"
            icon={<Icon icon={PlayGlyph} size="sm" />} onClick={onOpenPreview} />}
          <DropdownMenu
            hasChevron={false}
            style={MENU_SURFACE}
            onOpenChange={setIsMenuOpen}
            button={{
              label: t('frame.menu.label'),
              tooltip: t('frame.menu.label'),
              variant: 'ghost',
              size: 'sm',
              isIconOnly: true,
              className: 'frame-nav-control',
              style: NAV_CONTROL,
              icon: <Icon icon={MoreIcon} size="sm" color="inherit" />,
            }}
          >
            {/* By name: a spread is a new object every render, so the compiler would redraw every row. */}
            <FrameMenuRows
              hasPreview={hasPreview}
              isMenuOpen={isMenuOpen}
              onResize={onResize}
              onRefresh={onRefresh}
              onOpenExternal={onOpenExternal}
              onOpenPreview={onOpenPreview}
              onOpenDevTools={onOpenDevTools}
              onRename={onRename}
              onDuplicate={onDuplicate}
              onRemove={onRemove}
            />
          </DropdownMenu>
        </HStack>
      )}
    </HStack>
  );
}

/** The ⋯ menu's rows alone, so they draw without a menu to open. */
export function FrameMenuRows({ hasPreview, isMenuOpen, onResize, onRefresh, onOpenExternal, onOpenPreview, onOpenDevTools, onRename, onDuplicate, onRemove }: FrameMenuRowsProps): React.JSX.Element {
  return (
    <>
      {FRAME_PRESETS.map((preset) => (
        <DropdownMenuItem
          key={preset.labelKey}
          label={
            <HStack vAlign="center" gap={2}>
              <Text size="sm">{t(preset.labelKey)}</Text>
              <Text size="sm" color="disabled">
                {presetDimensions(preset)}
              </Text>
            </HStack>
          }
          endContent={<Icon icon={preset.icon} size="md" color="secondary" />}
          onClick={() => {
            onResize(preset);
          }}
        />
      ))}
      <Divider isFullBleed />
      <DropdownMenuItem
        label={t('frame.menu.reload')}
        onClick={() => {
          onRefresh(false);
        }}
      />
      <Divider isFullBleed />
      <DropdownMenuItem label={t('frame.menu.openExternal')} onClick={onOpenExternal} />
      {hasPreview && <DropdownMenuItem label={t('frame.preview.title')} onClick={onOpenPreview} />}
      <Submenu
        label={t('frame.menu.devtools.group')}
        isParentOpen={isMenuOpen}
        row={
          <DropdownMenuItem
            label={t('frame.menu.devtools.group')}
            endContent={<Icon icon={ForwardIcon} size="sm" color="secondary" />}
          />
        }
      >
        <DropdownMenuItem
          label={t('frame.menu.devtools')}
          onClick={onOpenDevTools}
        />
        <DropdownMenuItem
          label={t('frame.menu.hardReload')}
          onClick={() => {
            onRefresh(true);
          }}
        />
      </Submenu>
      <Divider isFullBleed />
      <DropdownMenuItem
        label={t('frame.menu.rename')}
        onClick={onRename}
      />
      <DropdownMenuItem
        label={t('frame.menu.duplicate')}
        endContent={<MenuKeyHint keys={shortcutGlyph('canvas.duplicate-frame')} />}
        onClick={onDuplicate}
      />
      <DropdownMenuItem
        label={t('frame.menu.remove')}
        endContent={<MenuKeyHint keys="⌫" />}
        onClick={onRemove}
      />
    </>
  );
}

const OPEN_EXTERNAL_CONTROL: React.CSSProperties = {
  position: 'absolute',
  right: 1,
  top: '50%',
  transform: 'translateY(-50%)',
  width: 21,
  height: 21,
  minWidth: 21,
  padding: 0,
  borderRadius: 'var(--radius-full)',
};

const INPUT_STYLE: React.CSSProperties = {
  flex: '1 1 0',
  minWidth: 0,
  background: 'transparent',
  border: 'none',
  outline: 'none',
  padding: 0,
  color: 'var(--color-text-primary)',
  fontFamily: 'var(--font-family-body)',
  fontSize: 'var(--font-size-sm)',
  fontWeight: 'var(--font-weight-normal)',
  caretColor: 'var(--color-text-primary)',
};

// The address centres between unequal groups, so the name gives back the left's surplus to sit on the frame's centre.
function centringRightInset(data: FrameNodeData, inset: string): string {
  const surplus = leadingControlSurplus(data);
  return surplus === 0 ? inset : `calc(${inset} + ${String(surplus)} * ${NAV_CONTROL.width})`;
}
