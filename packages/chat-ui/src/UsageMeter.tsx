import { createContext, useContext, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { Divider } from '@astryxdesign/core/Divider';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Popover } from '@astryxdesign/core/Popover';
import { ProgressBar } from '@astryxdesign/core/ProgressBar';
import { Text } from '@astryxdesign/core/Text';
import { Tooltip } from '@astryxdesign/core/Tooltip';
import { usageSurface, usageTransition, type UsageSurface, type UsageTransition } from './usageTransition.js';

const UsageMotion = createContext(false);

const MOTION = `
[popover]:has([data-usage-surface]) {
  --text-body-size: inherit;
  --spacing-1: inherit;
  --spacing-2: inherit;
  --radius-container: inherit;
  max-width: none;
  animation: none;
  opacity: 0;
  transform: translateY(var(--spacing-1)) scale(.95);
  transform-origin: bottom right;
  transition: opacity var(--duration-fast-max) var(--ease-standard),
    transform var(--duration-fast-max) var(--ease-standard),
    display var(--duration-fast-max) allow-discrete,
    overlay var(--duration-fast-max) allow-discrete;
}
[popover]:has([data-usage-surface]):popover-open { opacity: 1; transform: none; }
@starting-style {
  [popover]:has([data-usage-surface]):popover-open {
    opacity: 0; transform: translateY(var(--spacing-1)) scale(.95);
  }
}
[popover]:has([data-usage-surface]) > div { padding: 0; }
.studio-usage-expand {
  display: grid;
  grid-template-rows: 1fr;
  opacity: 1;
  transition: grid-template-rows var(--duration-fast-max) var(--ease-standard),
    opacity var(--duration-fast-max) var(--ease-standard),
    visibility var(--duration-fast-max) allow-discrete;
}
.studio-usage-expand[data-empty] { grid-template-rows: 0fr; opacity: 0; visibility: hidden; }
.studio-usage-expand > div { min-height: 0; overflow: hidden; }
@starting-style { .studio-usage-row { grid-template-rows: 0fr; opacity: 0; } }
.studio-usage-row + .studio-usage-row > div > div { padding-top: var(--spacing-4); }
.studio-usage-bar [role="progressbar"] > div {
  width: 100% !important;
  transform: scaleX(var(--studio-usage-fill));
  transform-origin: left;
  transition: transform var(--duration-fast-max) var(--ease-standard);
}
.studio-usage-ring { transition: stroke-dashoffset var(--duration-fast-max) var(--ease-standard); }
.studio-usage-fade { display: grid; position: relative; }
.studio-usage-fade > span { grid-area: 1 / 1; }
.studio-usage-fade [data-previous] { position: absolute; inset: 0; pointer-events: none; }
.studio-usage-fade [data-entering] { animation: studio-usage-in var(--duration-fast-max) var(--ease-standard); }
.studio-usage-fade [data-previous] { animation: studio-usage-out var(--duration-fast-max) var(--ease-standard) forwards; }
@keyframes studio-usage-in { from { opacity: 0; } to { opacity: 1; } }
@keyframes studio-usage-out { from { opacity: 1; } to { opacity: 0; } }
@media (prefers-reduced-motion: reduce) {
  [popover]:has([data-usage-surface]), .studio-usage-expand, .studio-usage-bar [role="progressbar"] > div, .studio-usage-ring {
    transition: none;
  }
  .studio-usage-fade [data-entering], .studio-usage-fade [data-previous] { animation: none; }
  .studio-usage-fade [data-previous] { display: none; }
}
`;

function subscribeMotion(listener: () => void): () => void {
  const media = matchMedia('(prefers-reduced-motion: reduce)');
  media.addEventListener('change', listener);
  return () => media.removeEventListener('change', listener);
}

function UsageFade({ children }: { children: string }): React.JSX.Element {
  const animate = useContext(UsageMotion);
  const [state, setState] = useState<UsageTransition>({ phase: 'settled', nextOwner: 1, current: children });
  if (children !== state.current || (!animate && state.phase === 'changing')) {
    setState(usageTransition(state, { type: 'replace', value: children, reduced: !animate }));
  }
  return (
    <span className="studio-usage-fade">
      {state.phase === 'changing' ? <span key={`previous-${state.owner}`} data-previous aria-hidden="true">{state.previous}</span> : null}
      <span
        key={state.phase === 'changing' ? state.owner : state.nextOwner - 1}
        data-entering={state.phase === 'changing' ? '' : undefined}
        onAnimationEnd={state.phase === 'changing' ? () => setState((current) => usageTransition(current, { type: 'finish', owner: state.owner })) : undefined}
      >{state.current}</span>
    </span>
  );
}

export interface UsageLimit {
  id: string;
  label: string;
  resetLabel: string;
  percentLabel: string;
  percent?: number;
}

export interface UsageMeterProps {
  percent: number;
  label: string;
  tooltipTitle: string;
  tooltipDetail: string;
  tooltipConsequence?: string;
  contextTitle: string;
  contextDetail: string;
  limitsTitle: string;
  limits: UsageLimit[];
}

export type UsageSeverity = 'calm' | 'warn' | 'critical';

export const USAGE_WARN_AT = 70;
export const USAGE_CRITICAL_AT = 90;

export function usageSeverity(percent: number): UsageSeverity {
  if (percent >= USAGE_CRITICAL_AT) return 'critical';
  if (percent >= USAGE_WARN_AT) return 'warn';
  return 'calm';
}

const RING_SIZE = 18;
const RING_RADIUS = 6.5;
const RING_STROKE = 2.5;
const CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function Ring({ percent, isLit = false }: { percent: number; isLit?: boolean }): React.JSX.Element {
  const filled = (Math.min(100, Math.max(0, percent)) / 100) * CIRCUMFERENCE;
  const ink = isLit ? 'var(--color-text-primary)' : 'var(--color-icon-secondary)';
  return (
    <svg
      width={RING_SIZE}
      height={RING_SIZE}
      viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
      aria-hidden="true"
      focusable="false"
    >
      <circle
        cx={RING_SIZE / 2}
        cy={RING_SIZE / 2}
        r={RING_RADIUS}
        fill="none"
        stroke={isLit ? 'color-mix(in srgb, var(--color-text-primary) 28%, transparent)' : 'var(--color-border)'}
        strokeWidth={RING_STROKE}
      />
      <circle
        cx={RING_SIZE / 2}
        cy={RING_SIZE / 2}
        r={RING_RADIUS}
        fill="none"
        stroke={ink}
        strokeWidth={RING_STROKE}
        strokeLinecap="round"
        className="studio-usage-ring"
        strokeDasharray={`${CIRCUMFERENCE} ${CIRCUMFERENCE}`}
        strokeDashoffset={CIRCUMFERENCE - filled}
        transform={`rotate(-90 ${RING_SIZE / 2} ${RING_SIZE / 2})`}
      />
    </svg>
  );
}

function StateDot(): React.JSX.Element {
  return (
    <svg width={8} height={8} viewBox="0 0 8 8" style={{ flexShrink: 0 }} aria-hidden="true" focusable="false">
      <circle cx={4} cy={4} r={3} fill="var(--color-icon-secondary)" />
    </svg>
  );
}

// Exported for the showroom's still life.
export function UsageTooltipBody({
  title,
  detail,
  consequence,
}: {
  title: string;
  detail: string;
  consequence?: string;
}): React.JSX.Element {
  return (
    <VStack gap={2} style={{ textAlign: 'left', width: '100%', alignItems: 'stretch' }}>
      <div style={{ position: 'relative' }}>
        <span style={{ position: 'absolute', left: 'calc(-1 * var(--spacing-3))', top: '50%', transform: 'translateY(-50%)', display: 'flex' }}><StateDot /></span>
        <Text type="body" weight="medium" color="inherit">
          <UsageFade>{title}</UsageFade>
        </Text>
      </div>
      <div style={{ fontVariantNumeric: 'tabular-nums' }}>
        <Text type="supporting" color="inherit">
          <UsageFade>{detail}</UsageFade>
        </Text>
        <div className="studio-usage-expand" data-empty={consequence === undefined ? '' : undefined} aria-hidden={consequence === undefined}>
          <div>
            <div style={{ paddingTop: 'var(--spacing-2)', opacity: 0.7 }}>
              <Text type="supporting" color="inherit">{consequence}</Text>
            </div>
          </div>
        </div>
      </div>
    </VStack>
  );
}

function LimitRow({ limit }: { limit: UsageLimit }): React.JSX.Element {
  return (
    <VStack gap={1} style={{ width: '100%' }}>
      <VStack gap={0.5} style={{ width: '100%' }}>
        <HStack vAlign="center" style={{ width: '100%', gap: 'var(--spacing-2)' }}>
          <Text type="body" style={{ flex: 1, minWidth: 0 }}>
            {limit.label}
          </Text>
          <Text type="supporting" color="secondary" style={{ fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}>
            <UsageFade>{limit.percentLabel}</UsageFade>
          </Text>
        </HStack>
        {limit.resetLabel === '' ? null : <Text type="supporting" color="secondary"><UsageFade>{limit.resetLabel}</UsageFade></Text>}
      </VStack>
      {limit.percent === undefined ? null : (
        <ProgressBar
          className="studio-usage-bar"
          style={{ '--studio-usage-fill': Math.min(100, Math.max(0, limit.percent)) / 100 } as CSSProperties}
          value={limit.percent}
          label={limit.label}
          isLabelHidden
        />
      )}
    </VStack>
  );
}

function UsageLimits({ title, limits }: { title: string; limits: UsageLimit[] }): React.JSX.Element {
  return (
    <VStack gap={2} style={{ width: '100%' }}>
      <Text type="supporting" color="inherit">{title}</Text>
      <div style={{ width: '100%' }}>
        {limits.map((limit) => (
          <div key={limit.id} className="studio-usage-expand studio-usage-row">
            <div><LimitRow limit={limit} /></div>
          </div>
        ))}
      </div>
    </VStack>
  );
}

export function UsageMeter({
  percent,
  label,
  tooltipTitle,
  tooltipDetail,
  tooltipConsequence,
  contextTitle,
  contextDetail,
  limitsTitle,
  limits,
}: UsageMeterProps): React.JSX.Element {
  const [surface, setSurface] = useState<UsageSurface>('closed');
  const isOpen = surface === 'pinned';
  const reduced = useSyncExternalStore(subscribeMotion, () => matchMedia('(prefers-reduced-motion: reduce)').matches, () => true);

  const body = (kind: UsageSurface, title: string, detail: string): React.JSX.Element => (
    <UsageMotion value={surface === kind && !reduced}>
      <VStack data-usage-surface gap={0} style={{ width: 216, padding: 'var(--spacing-4)', boxSizing: 'content-box' }}>
        <UsageTooltipBody title={title} detail={detail} {...(tooltipConsequence === undefined ? {} : { consequence: tooltipConsequence })} />
        <div className="studio-usage-expand" data-empty={limits.length === 0 ? '' : undefined} aria-hidden={limits.length === 0} style={{ width: '100%' }}>
          <div>
            <VStack gap={4} style={{ paddingTop: 'var(--spacing-4)' }}>
              <Divider />
              <UsageLimits title={limitsTitle} limits={limits} />
            </VStack>
          </div>
        </div>
      </VStack>
    </UsageMotion>
  );

  const trigger = (
    <IconButton
      label={label}
      icon={<Ring percent={percent} isLit={isOpen} />}
      variant="ghost"
      size="sm"
      data-testid="chat-usage-meter"
      style={isOpen ? { backgroundColor: 'var(--color-overlay-pressed)' } : undefined}
    />
  );

  return (
    <>
      <style href="studio-usage-motion" precedence="default">{MOTION}</style>
      <Popover
        content={body('pinned', tooltipConsequence === undefined ? contextTitle : tooltipTitle, contextDetail)}
        placement="above"
        alignment="end"
        isOpen={isOpen}
        onOpenChange={(open) => setSurface((current) => usageSurface(current, open ? 'pin' : 'dismiss'))}
        hasCloseButton={false}
        style={{ padding: 0 }}
        label={label}
      >
        <Tooltip
          content={body('hover', tooltipTitle, tooltipDetail)}
          isEnabled={!isOpen}
          {...(isOpen ? { isOpen: false } : {})}
          onOpenChange={(open) => setSurface((current) => usageSurface(current, open ? 'hover-open' : 'hover-close'))}
          placement="above"
        >
          {trigger}
        </Tooltip>
      </Popover>
    </>
  );
}
