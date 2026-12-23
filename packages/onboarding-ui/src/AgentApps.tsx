import { cloneElement, createContext, isValidElement, use, useCallback, useState, type ReactNode } from 'react';
import { Button, type ButtonVariant } from '@astryxdesign/core/Button';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { Link } from '@astryxdesign/core/Link';
import { Text } from '@astryxdesign/core/Text';
import { Tooltip } from '@astryxdesign/core/Tooltip';
import { GlyphSlot, ShimmerText, sentenceParts } from '@studio/chat-ui';
import { Well } from './HarnessTile.js';

declare module '@astryxdesign/core/Button' {
  interface ButtonVariantMap {
    outline: true;
  }
}

export type AgentAppsDensity = 'onboarding' | 'settings';

const SIZES = {
  onboarding: { row: 72, inset: 20, well: 40, wellRadius: 10, glyph: 20, name: 'large', button: 'md', groupRadius: 12, gap: 6, nameGap: 0 },
  settings: { row: 64, inset: 20, well: 32, wellRadius: 8, glyph: 16, name: 'body', button: 'sm', groupRadius: 10, gap: 5, nameGap: 0.5 },
} as const;

const DensityContext = createContext<AgentAppsDensity>('onboarding');

/**
 * One button family per density: onboarding outlines every row's main button, Get and the prompt's included; Settings keeps its grey chip throughout.
 * The ghost is the only other weight, so two buttons that look different always do different kinds of thing.
 */
function mainVariant(density: AgentAppsDensity): ButtonVariant {
  return density === 'settings' ? 'secondary' : 'outline';
}

/** An outline glyph's ink box is 15/20 of its slot, the brand marks' 16.5/20: drawn 1.1 times larger it takes their box, at either density (the Icon only comes in whole token sizes). */
const OUTLINE_GLYPH_SCALE = 1.1;

/** The widest main button among the rows that carry a ghost, so every ghost lands in one column whatever its row's main label. */
const MainColumnContext = createContext<(id: string, width: number | null) => void>(() => {});
const MAIN_COLUMN = '--agent-app-main-column';

function useSizes(): (typeof SIZES)[AgentAppsDensity] {
  return SIZES[use(DensityContext)];
}

function LiveDot(): React.JSX.Element {
  return (
    <span
      data-agent-app-dot="live"
      style={{ display: 'block', width: 8, height: 8, flex: 'none', borderRadius: '50%', ...({ cornerShape: 'round' } as React.CSSProperties), background: 'var(--color-icon-teal)' }}
    />
  );
}

function Divider(): React.JSX.Element {
  const { inset } = useSizes();
  return <span aria-hidden="true" style={{ position: 'absolute', top: 0, left: inset, right: inset, borderTop: '0.5px solid var(--color-border)' }} />;
}

/** A muted row's line sits one ink step under its name, which already drops to secondary. */
const MUTED_LINE = { color: 'var(--color-icon-secondary)' } as const;

/** The sweep peaks halfway between the line and the name, so a waiting line never outweighs the app it belongs to. */
const WAITING_CREST = 'color-mix(in srgb, var(--color-text-primary) 50%, var(--color-text-secondary))';

/**
 * A ghost is the theme's icon-button ink at rest, a step under the status line beside it; a worded ghost rests at the line's ink instead.
 * Keyboard focus lifts the label as hover does, so a focused Remove never reads as a ring around a disabled control.
 * The sibling quieted while the other button runs takes no pointer, so it never answers hover as if it were live.
 */
const GHOST_RULES = '[data-agent-app-ghost]:not([aria-disabled="true"]){color:var(--color-text-secondary)}[data-agent-app-ghost]:not([aria-disabled="true"]):is(:hover,:active,:focus-visible){color:var(--color-icon-primary)}:is([data-agent-app-ghost],[data-agent-app-main])[aria-disabled="true"]{pointer-events:none}';

/**
 * The outward arrow trails the label, where a link off the app carries it, at the button's 16px icon size.
 * Its ink is 9px in a 16px box, so 3px of the box's air is pulled in on each side: ink then sits 12px from the edge, as the label does.
 */
function OutwardGlyph({ children }: { children: ReactNode }): React.JSX.Element {
  return (
    <span style={{ display: 'inline-flex', marginInline: -3 }}>
      <GlyphSlot size={16}>{isValidElement<{ size?: number }>(children) ? cloneElement(children, { size: 16 }) : children}</GlyphSlot>
    </span>
  );
}

const SPINS = { isLoading: true, style: { opacity: 1, color: 'var(--color-icon-primary)' } } as const;

interface RowProps {
  glyph: ReactNode;
  glyphScale?: number;
  isMuted?: boolean;
  name: string;
  line: ReactNode;
  control: ReactNode;
  hasDivider: boolean;
  testId: string;
  facts?: Record<string, string>;
}

function Row({ glyph, glyphScale = 1, isMuted = false, name, line, control, hasDivider, testId, facts = {} }: RowProps): React.JSX.Element {
  const size = useSizes();
  const data = Object.fromEntries(Object.entries(facts).map(([key, value]) => [`data-${key}`, value]));
  return (
    <HStack gap={3} align="center" style={{ width: '100%', minHeight: size.row, paddingInline: size.inset, paddingBlock: 12, position: 'relative', boxSizing: 'border-box' }} data-testid={testId} {...data}>
      {hasDivider ? <Divider /> : null}
      <Well {...(isMuted ? { ink: 'var(--color-text-secondary)' } : {})} size={size.well} radius={size.wellRadius} glyph={size.glyph} glyphScale={glyphScale}>{glyph}</Well>
      <VStack gap={size.nameGap} align="start" style={{ flex: 1, minWidth: 0 }}>
        <Text type={size.name} weight="semibold" color={isMuted ? 'secondary' : 'primary'}>{name}</Text>
        {line}
      </VStack>
      <HStack gap={2} align="center" style={{ flexShrink: 0 }}>{control}</HStack>
    </HStack>
  );
}

export interface AgentAppRowAction {
  label: string;
  onPress: () => void;
}

/** What a press will do, shown on hover and focus: `notes` are sentences each holding one `{file}`, and `after` what follows the command. */
export interface AgentAppActionHover {
  label: string;
  command?: string;
  notes: readonly { template: string; file: string }[];
  after?: string;
}

const CODE = { fontFamily: 'var(--font-family-code)', fontSize: 11, lineHeight: 1.45, overflowWrap: 'break-word' } as const;
const HOVER_CARD = { display: 'flex', flexDirection: 'column', gap: 4, whiteSpace: 'normal', textAlign: 'start', wordBreak: 'auto-phrase' } as React.CSSProperties;

/** The command stays whole up to a wider card than a tip's own box allows, breaking only between its words. */
const HOVER_RULES = '.astryx-tooltip:has([data-agent-app-hover]){max-width:380px}.astryx-tooltip:has([data-agent-app-hover])>div{max-width:none}';

function ActionHover({ hover }: { hover: AgentAppActionHover }): React.JSX.Element {
  return (
    <span style={HOVER_CARD} data-tooltip-rich="true" data-agent-app-hover="" data-testid="agent-app-action-hover">
      <style href="agent-app-hover" precedence="medium">{HOVER_RULES}</style>
      <Text type="supporting" color="secondary">{hover.label}</Text>
      {hover.command === undefined ? null : <Text type="supporting" color="primary" style={CODE}>{hover.command}</Text>}
      {hover.notes.map((note) => (
        <Text key={note.file} type="supporting" color="secondary">
          {sentenceParts(note.template, ['file']).map((part, index) => ('text' in part ? part.text : <span key={index} style={{ ...CODE, color: 'var(--color-text-primary)' }}>{note.file}</span>))}
        </Text>
      ))}
      {hover.after === undefined ? null : <Text type="supporting" color="secondary">{hover.after}</Text>}
    </span>
  );
}

export interface AgentAppRowProps {
  id: string;
  name: string;
  glyph: ReactNode;
  status: string;
  /** Teal, and only for an app that is connected: a row that needs the person says so in words alone. */
  isLive?: boolean;
  isMuted?: boolean;
  isWaiting?: boolean;
  isBusy?: boolean;
  /** What the row is doing while busy; without it the status line shimmers in its own words. */
  busyStatus?: string;
  /** Which button started the busy work, so the spinner lands on the one pressed; the main one unless said. */
  busyAction?: 'action' | 'secondary';
  action?: AgentAppRowAction & { icon?: ReactNode; hover?: AgentAppActionHover };
  secondaryAction?: AgentAppRowAction;
}

export function AgentAppRow({ row, hasDivider }: { row: AgentAppRowProps; hasDivider: boolean }): React.JSX.Element {
  const size = useSizes();
  const density = use(DensityContext);
  const reportMain = use(MainColumnContext);
  const isBusy = row.isBusy === true;
  const isSecondaryBusy = isBusy && row.busyAction === 'secondary' && row.secondaryAction !== undefined;
  const isActionBusy = isBusy && !isSecondaryBusy;
  const isMuted = row.isMuted === true;
  // At rest (a still, reduced motion) a shimmering line keeps the ink and weight of every other line; only the sweep says it is live.
  const isShimmering = row.isWaiting === true || isBusy;
  const line = (
    <HStack gap={1.5} align="center">
      {row.isLive === true ? <LiveDot /> : null}
      {isShimmering ? (
        <ShimmerText isActive type="supporting" weight="normal" base="var(--color-text-secondary)" crest={WAITING_CREST} crestCh={8} hasGlow={false}>{isBusy ? row.busyStatus ?? row.status : row.status}</ShimmerText>
      ) : (
        <Text type="supporting" color="secondary" {...(isMuted ? { style: MUTED_LINE } : {})}>{row.status}</Text>
      )}
    </HStack>
  );
  const opensPage = row.action?.icon === undefined ? null : <OutwardGlyph>{row.action.icon}</OutwardGlyph>;
  const hasGhost = row.secondaryAction !== undefined;
  const main = row.action === undefined ? null : { label: row.action.label, variant: mainVariant(density), size: size.button, ...(opensPage === null ? {} : { endContent: opensPage }) };
  const hasHover = row.action?.hover !== undefined && !isBusy;
  return (
    <Row
      glyph={row.glyph}
      isMuted={isMuted}
      name={row.name}
      line={line}
      hasDivider={hasDivider}
      testId={`agent-app-${row.id}`}
      facts={{ busy: String(isBusy), live: String(row.isLive === true) }}
      control={(
        <>
          {row.secondaryAction === undefined ? null : (
            <>
              <style href="agent-app-ghost" precedence="medium">{GHOST_RULES}</style>
              <Button label={row.secondaryAction.label} variant="ghost" size={size.button} isDisabled={isActionBusy} {...(isSecondaryBusy ? SPINS : {})} onClick={row.secondaryAction.onPress} data-agent-app-ghost="" data-testid={`agent-app-${row.id}-secondary`} />
            </>
          )}
          {row.action === undefined || main === null ? null : (
            // Busy keeps the button's own look at full strength with its spinner, never the library's half-opacity disabled slab.
            <span style={{ display: 'inline-grid', position: 'relative', ...(hasGhost ? { minWidth: `var(${MAIN_COLUMN}, 0px)` } : {}) }}>
              <Tooltip content={row.action.hover === undefined ? null : <ActionHover hover={row.action.hover} />} isEnabled={hasHover} {...(hasHover ? {} : { isOpen: false })} placement="below" alignment="end" hasHoverIndication={false}>
                <Button {...main} isDisabled={isSecondaryBusy} {...(isActionBusy ? { ...SPINS, isInterruptible: true } : {})} onClick={row.action.onPress} data-agent-app-main="" data-testid={`agent-app-${row.id}-action`} />
              </Tooltip>
              {hasGhost ? (
                <span
                  aria-hidden="true"
                  inert
                  style={{ position: 'absolute', visibility: 'hidden', pointerEvents: 'none', display: 'inline-flex' }}
                  ref={(sizer) => {
                    if (sizer === null) return;
                    const observer = new ResizeObserver(() => reportMain(row.id, sizer.getBoundingClientRect().width));
                    observer.observe(sizer);
                    return () => {
                      observer.disconnect();
                      reportMain(row.id, null);
                    };
                  }}
                >
                  <Button {...main} tabIndex={-1} />
                </span>
              ) : null}
            </span>
          )}
        </>
      )}
    />
  );
}

export interface AgentAppPromptRowProps {
  name: string;
  line: string;
  glyph: ReactNode;
  prompt: string;
  isOpen: boolean;
  isCopied: boolean;
  showLabel: string;
  copyLabel: string;
  copiedLabel: string;
  copyGlyph: ReactNode;
  copiedGlyph: ReactNode;
  onShow: () => void;
  onCopy: () => void;
  hasDivider?: boolean;
}

/** The air every row keeps under its tile (72 − 40, 64 − 32, halved), so the box closes under the well on the rows' rhythm. */
const WELL_FOOT = 16;
const PROMPT_LINES = 9;

/**
 * The copy glyph's ink starts 1.3px inside its box while the label's last letter ends almost on its own: measured, the ink sat 1.25px right of centre.
 * Half a pixel moves from the leading padding to the trailing one, leaving 0.25px, under what a pixel can show.
 */
const ICON_FACE_PAD = { paddingInlineStart: 'calc(var(--spacing-3) - 0.5px)', paddingInlineEnd: 'calc(var(--spacing-3) + 0.5px)' } as const;

/** Show prompt puts the prompt in a well, and the same button then copies it. */
export function AgentAppPromptRow({ name, line, glyph, prompt, isOpen, isCopied, showLabel, copyLabel, copiedLabel, copyGlyph, copiedGlyph, onShow, onCopy, hasDivider = false }: AgentAppPromptRowProps): React.JSX.Element {
  const size = useSizes();
  const variant = mainVariant(use(DensityContext));
  // Show prompt, Copy prompt and Copied share one grid cell, so the button holds one width through all three and never moves under the pointer.
  // Every face is centred. Copy prompt and Copied set their words in one shared box as wide as the longer of the two, so the icon and the first letter stay put when Copied comes and goes.
  const copyWords = (shown: string): ReactNode => (
    <span style={{ display: 'inline-grid', justifyItems: 'start' }}>
      {[copyLabel, copiedLabel].map((words) => (
        <span key={words} aria-hidden={words === shown ? undefined : true} style={{ gridArea: '1 / 1', ...(words === shown ? {} : { visibility: 'hidden' }) }}>{words}</span>
      ))}
    </span>
  );
  const faces = [
    { key: 'show', label: showLabel },
    { key: 'copy', label: copyLabel, icon: copyGlyph, words: copyWords(copyLabel) },
    { key: 'copied', label: copiedLabel, icon: copiedGlyph, words: copyWords(copiedLabel) },
  ] as const;
  const face = faces[isOpen ? (isCopied ? 2 : 1) : 0];
  const faceProps = (f: (typeof faces)[number]) => ({ label: f.label, variant, size: size.button, ...('icon' in f ? { icon: f.icon, children: f.words, style: ICON_FACE_PAD } : {}) });
  const button = (
    <span style={{ display: 'inline-grid' }}>
      <Button
        {...faceProps(face)}
        onClick={isOpen ? onCopy : onShow}
        style={{ ...('icon' in face ? ICON_FACE_PAD : {}), gridArea: '1 / 1' }}
        data-testid={isOpen ? 'agent-app-diy-copy' : 'agent-app-diy-show'}
        {...(isOpen ? { 'data-copied': String(isCopied) } : {})}
      />
      {faces.map((sizer) => (
        <span key={sizer.key} aria-hidden="true" inert style={{ gridArea: '1 / 1', visibility: 'hidden', display: 'inline-flex' }}>
          <Button {...faceProps(sizer)} tabIndex={-1} />
        </span>
      ))}
    </span>
  );
  return (
    <VStack gap={0} width="100%" data-testid="agent-app-diy" data-open={String(isOpen)}>
      <Row glyph={glyph} glyphScale={OUTLINE_GLYPH_SCALE} name={name} line={<Text type="supporting" color="secondary">{line}</Text>} control={button} hasDivider={hasDivider} testId="agent-app-diy-row" />
      {isOpen ? (
        <VStack gap={0} width="100%" style={{ paddingInline: size.inset, paddingBottom: WELL_FOOT, boxSizing: 'border-box' }}>
          <Text
            data-testid="agent-app-diy-prompt"
            color="secondary"
            style={{ display: 'block', padding: '12px 14px', borderRadius: size.wellRadius, background: 'color-mix(in srgb, var(--color-text-primary) 6%, transparent)', fontFamily: 'var(--font-family-code)', fontSize: 13, lineHeight: 1.6, maxHeight: `calc(${String(PROMPT_LINES)} * 1lh)`, overflowY: 'auto', overscrollBehavior: 'contain', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', userSelect: 'text' }}
          >
            {prompt}
          </Text>
        </VStack>
      ) : null}
    </VStack>
  );
}

export interface AgentAppGroupLink {
  label: string;
  icon: ReactNode;
  onPress: () => void;
}

const TAG = { fontSize: 11, lineHeight: '16px', paddingInline: 6, border: '0.5px solid var(--color-border)', borderRadius: 4, whiteSpace: 'nowrap' } as const;

/** A quiet outlined tag beside a section's label, in the label's ink. */
export function AgentAppsTag({ label, testId }: { label: string; testId?: string }): React.JSX.Element {
  return <Text type="supporting" color="secondary" style={TAG} data-testid={testId}>{label}</Text>;
}

/** A quiet link off the app, its outward arrow trailing the words. */
export function AgentAppsLink({ link, testId }: { link: AgentAppGroupLink; testId?: string }): React.JSX.Element {
  return (
    <Link type="supporting" color="secondary" hasUnderline={false} onClick={link.onPress} data-testid={testId}>
      <HStack gap={1} align="center" as="span">
        {link.label}
        <GlyphSlot size={12}>{isValidElement<{ size?: number }>(link.icon) ? cloneElement(link.icon, { size: 12 }) : link.icon}</GlyphSlot>
      </HStack>
    </Link>
  );
}

/** One section: a quiet label, with a tag beside it and a link at its far end, over its rows in one box. */
export function AgentAppGroup({ label, tag, link, testId, children }: { label?: string; tag?: string; link?: AgentAppGroupLink; testId?: string; children: ReactNode }): React.JSX.Element {
  const size = useSizes();
  const hasHeader = label !== undefined || link !== undefined;
  return (
    <VStack width="100%" gap={2} data-testid={testId}>
      {hasHeader ? (
        <HStack gap={2} align="center" justify="between" style={{ width: '100%' }}>
          <HStack gap={2} align="center" style={{ minWidth: 0 }}>
            {label === undefined ? null : <Text type="supporting" weight="medium" color="secondary">{label}</Text>}
            {tag === undefined ? null : <AgentAppsTag label={tag} {...(testId === undefined ? {} : { testId: `${testId}-tag` })} />}
          </HStack>
          {link === undefined ? null : <AgentAppsLink link={link} {...(testId === undefined ? {} : { testId: `${testId}-link` })} />}
        </HStack>
      ) : null}
      <VStack gap={0} style={{ width: '100%', border: '0.5px solid var(--color-border)', borderRadius: size.groupRadius, overflow: 'hidden' }}>{children}</VStack>
    </VStack>
  );
}

export function AgentAppRows({ rows }: { rows: readonly AgentAppRowProps[] }): React.JSX.Element {
  return <>{rows.map((row, index) => <AgentAppRow key={row.id} row={row} hasDivider={index > 0} />)}</>;
}

export function AgentApps({ density = 'onboarding', children }: { density?: AgentAppsDensity; children: ReactNode }): React.JSX.Element {
  const [mainWidths, setMainWidths] = useState<Readonly<Record<string, number>>>({});
  const reportMain = useCallback(
    (id: string, width: number | null): void =>
      setMainWidths((widths) => {
        if (width === null) return Object.fromEntries(Object.entries(widths).filter(([key]) => key !== id));
        return widths[id] === width ? widths : { ...widths, [id]: width };
      }),
    [],
  );
  const column = Math.max(0, ...Object.values(mainWidths));
  return (
    <DensityContext value={density}>
      <MainColumnContext value={reportMain}>
        <VStack width="100%" gap={SIZES[density].gap} data-testid="agent-app-list" data-density={density} style={{ [MAIN_COLUMN]: `${String(column)}px` } as React.CSSProperties}>{children}</VStack>
      </MainColumnContext>
    </DensityContext>
  );
}

export interface AgentAppMark {
  glyph: ReactNode;
  isLive?: boolean;
}

export interface AgentAppsSectionProps {
  title: string;
  buttonLabel: string;
  marks: readonly AgentAppMark[];
  isConnected: boolean;
  onPress: () => void;
  testId?: string;
}

/** The agents step's own row for agent apps: their marks, the server's name and one button. */
export function AgentAppsSection({ title, buttonLabel, marks, isConnected, onPress, testId }: AgentAppsSectionProps): React.JSX.Element {
  return (
    <HStack
      gap={3}
      align="center"
      style={{ width: '100%', minHeight: 72, paddingInline: 20, paddingBlock: 12, boxSizing: 'border-box', border: '0.5px solid var(--color-border)', borderRadius: 12 }}
      data-testid={testId ?? 'agent-apps-section'}
      data-connected={String(isConnected)}
    >
      <HStack gap={1.5} align="center" aria-hidden="true">
        {marks.map((mark, index) => (
          <span key={index} style={{ position: 'relative', display: 'flex' }}>
            <Well size={36}>{mark.glyph}</Well>
            {mark.isLive === true ? <span style={{ position: 'absolute', right: -3, top: -3, borderRadius: '50%', boxShadow: '0 0 0 2px var(--studio-ground)' }}><LiveDot /></span> : null}
          </span>
        ))}
      </HStack>
      <Text type="large" weight="medium" color="primary" style={{ flex: 1, minWidth: 0 }}>{title}</Text>
      <Button label={buttonLabel} variant={isConnected ? 'secondary' : 'primary'} size="md" onClick={onPress} data-testid="agent-apps-open" />
    </HStack>
  );
}
