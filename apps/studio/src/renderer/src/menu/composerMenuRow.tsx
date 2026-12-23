import { Icon, type IconType } from '@astryxdesign/core/Icon';
import { Item } from '@astryxdesign/core/Item';
import { CheckIcon, ForwardIcon } from '../icons/glyphs.js';
import { MenuKeyHint } from './surface.js';

/** Centres a top-aligned glyph on the title's line above a subtitle; the title's line box is taller than the 16px glyph. */
const TITLE_LINE_ICON = { marginBlockStart: 2 } as const;

export const MENU_ITEM_STYLE = { minWidth: 160 } as const;

/** Astryx's radius is a StyleX class, so naming the token is the only way these match the controls beside them. */
export const COMPOSER_TRIGGER_STYLE = {
  paddingInline: 'var(--spacing-2)',
  paddingBlock: 'var(--spacing-1)',
  borderRadius: 'var(--radius-element)',
  fontSize: 'var(--text-supporting-size)',
  fontWeight: 500,
  lineHeight: 'normal',
  minHeight: 0,
  minWidth: 0,
} as const;

export function MenuHeading({ label }: { label: string }): React.JSX.Element {
  return (
    <div
      // A `menuitem` role here puts a stop the user cannot activate on the arrow-key walk.
      role="presentation"
      style={{
        paddingInline: 'var(--spacing-2)',
        paddingBlockStart: 'var(--spacing-2)',
        paddingBlockEnd: 'var(--spacing-1)',
        color: 'var(--color-text-gray)',
        fontSize: 'var(--text-supporting-size)',
      }}
    >
      {label}
    </div>
  );
}

export function MenuRow({
  label,
  description,
  icon,
  isSelected,
  hasPopout,
  keys,
  onClick,
  style = MENU_ITEM_STYLE,
  testId,
  value,
  isDisabled = false,
}: {
  label: string;
  description?: string;
  icon?: IconType;
  isSelected: boolean;
  hasPopout?: boolean;
  /** The row's accelerator, already in glyphs. */
  keys?: string;
  onClick: () => void;
  style?: React.CSSProperties;
  testId?: string;
  value?: string;
  isDisabled?: boolean;
}): React.JSX.Element {
  return (
    <Item
      as="div"
      role="menuitem"
      tabIndex={-1}
      label={label}
      {...(description === undefined ? {} : { description: <span style={{ display: 'block', fontSize: 'var(--font-size-sm)', lineHeight: 1.3, marginBlockStart: 0, color: 'var(--color-text-gray)' }}>{description}</span>, align: 'start' as const })}
      isDisabled={isDisabled}
      {...(icon === undefined ? {} : { startContent: <Icon icon={icon} size="sm" color="inherit" style={description === undefined ? undefined : TITLE_LINE_ICON} /> })}
      // `Item`'s own `isSelected` paints the sidebar's selected pair; selection rides `data-selected`.
      className="composer-menu-item"
      data-testid={testId}
      data-value={value}
      data-selected={isSelected ? 'true' : undefined}
      aria-haspopup={hasPopout ? 'menu' : undefined}
      // Withheld, not guarded inside: `Item` hands a row with a `role` its own `onClick` unchecked, so a disabled row ran its command (ONL-3185).
      onClick={isDisabled ? undefined : onClick}
      endContent={
        <>
          {keys !== undefined && <MenuKeyHint keys={keys} />}
          {isSelected && <Icon icon={CheckIcon} size="sm" color="inherit" />}
          {hasPopout && <Icon icon={ForwardIcon} size="sm" color="inherit" />}
        </>
      }
      style={style}
    />
  );
}
