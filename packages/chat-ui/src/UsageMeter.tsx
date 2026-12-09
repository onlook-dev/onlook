import { createContext, useContext, useLayoutEffect, useReducer, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { Divider } from '@astryxdesign/core/Divider';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Popover } from '@astryxdesign/core/Popover';
import { ProgressBar } from '@astryxdesign/core/ProgressBar';
import { Text } from '@astryxdesign/core/Text';
import { Tooltip } from '@astryxdesign/core/Tooltip';
import { usageLimitRows, usageSurface, usageTransition, type UsageLimitRow, type UsageSurface, type UsageTransition } from './usageTransition.js';

const UsageMotion = createContext(false);

const MOTION = `
[popover]:has([data-usage-surface]) {
  --text-body-size: inherit;
  --spacing-1: inherit;
  --spacing-2: inherit;
  --radius-container: inherit;
  max-width: none;
  animation: none;
  transition: none;
}
[popover]:has([data-usage-surface]) > div { padding: 0; }
.studio-usage-expand {
  display: grid;
  grid-template-rows: 1fr;
  opacity: 1;
}
[data-usage-surface='active'] .studio-usage-expand {
  transition: grid-template-rows var(--duration-medium-min) var(--ease-standard),
    opacity var(--duration-medium-min) var(--ease-standard),
    visibility var(--duration-medium-min) var(--ease-standard);
}
.studio-usage-expand:is([data-empty], [data-staging]) { grid-template-rows: 0fr; opacity: 0; visibility: hidden; }
.studio-usage-expand > div { min-height: 0; overflow: hidden; }
.studio-usage-row > div > div { padding-top: 0; }
.studio-usage-row[data-spaced] > div > div { padding-top: var(--spacing-4); }
[data-usage-surface='active'] .studio-usage-row > div > div {
  transition: padding-top var(--duration-medium-min) var(--ease-standard);
}
.studio-usage-bar [role="progressbar"] > div {
  width: 100% !important;
  transform: scaleX(var(--studio-usage-fill));
  transform-origin: left;
  transition: transform var(--duration-fast-max) var(--ease-standard);
}
.studio-usage-ring { transition: stroke-dashoffset var(--duration-fast-max) var(--ease-standard); }
.studio-usage-context .studio-usage-fade > span { text-box: trim-both cap alphabetic; }
.studio-usage-expand.studio-usage-advice > div { overflow: clip; overflow-clip-margin: 3px; }
.studio-usage-fade { display: grid; position: relative; }
.studio-usage-fade > span { grid-area: 1 / 1; }
.studio-usage-fade [data-previous] { position: absolute; inset: 0; pointer-events: none; }
.studio-usage-fade [data-entering] { animation: studio-usage-in var(--duration-fast-max) var(--ease-standard); }
.studio-usage-fade [data-previous] { animation: studio-usage-out var(--duration-fast-max) var(--ease-standard) forwards; }
@keyframes studio-usage-in { from { opacity: 0; } to { opacity: 1; } }
@keyframes studio-usage-out { from { opacity: 1; } to { opacity: 0; } }
@media (prefers-reduced-motion: reduce) {
  [data-usage-surface='active'] .studio-usage-expand, [data-usage-surface='active'] .studio-usage-row > div > div,
  .studio-usage-bar [role="progressbar"] > div, .studio-usage-ring {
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

function useUsageTransition<Value>(
  value: Value,
  equal: (previous: Value, next: Value) => boolean = Object.is,
  retain?: (state: UsageTransition<Value>) => Value,
  enabled = true,
) {
  const animate = useContext(UsageMotion) && enabled;
  const [state, setState] = useState<UsageTransition<Value>>({ phase: 'settled', nextOwner: 1, current: value });
  if (!equal(value, state.current) || (!animate && state.phase === 'changing')) {
    setState(usageTransition(state, { type: 'replace', value, reduced: !animate, ...(retain ? { retain } : {}) }));
  }
  return [state, setState] as const;
}

function UsageFade({ children }: { children: string }): React.JSX.Element {
  const [state, setState] = useUsageTransition(children);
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
  account?: string | null;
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
  const [advice, setAdvice] = useUsageTransition(consequence, Object.is, shownAdvice, consequence === undefined);
  return (
    <VStack className="studio-usage-context" gap={2} style={{ textAlign: 'left', width: '100%', alignItems: 'stretch' }}>
      <Text type="body" weight="medium">
        <UsageFade>{title}</UsageFade>
      </Text>
      <div>
        <Text type="supporting" color="secondary" hasTabularNumbers>
          <UsageFade>{detail}</UsageFade>
        </Text>
        <div
          className="studio-usage-expand studio-usage-advice"
          data-empty={consequence === undefined ? '' : undefined}
          aria-hidden={consequence === undefined}
          onTransitionEnd={advice.phase === 'changing' ? (event) => {
            if (event.target === event.currentTarget && event.propertyName === 'grid-template-rows') {
              setAdvice((state) => usageTransition(state, { type: 'finish', owner: advice.owner }));
            }
          } : undefined}
        >
          <div>
            <div style={{ paddingTop: 'var(--spacing-3)' }}>
              <Text type="supporting" color="secondary" hasCapsize>{shownAdvice(advice)}</Text>
            </div>
          </div>
        </div>
      </div>
    </VStack>
  );
}

function shownAdvice(state: UsageTransition<string | undefined>): string | undefined {
  return state.current ?? (state.phase === 'changing' ? state.previous : undefined);
}

function LimitRow({ limit }: { limit: UsageLimit }): React.JSX.Element {
  return (
    <VStack gap={1} style={{ width: '100%' }}>
      <VStack gap={0.5} style={{ width: '100%' }}>
        <HStack vAlign="center" style={{ width: '100%', gap: 'var(--spacing-2)' }}>
          <Text type="body" style={{ flex: 1, minWidth: 0 }}>
            {limit.label}
          </Text>
          <Text type="supporting" color="secondary" hasTabularNumbers style={{ flexShrink: 0 }}>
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

function sameLimits(previous: UsageLimitRow<UsageLimit>[], next: UsageLimitRow<UsageLimit>[]): boolean {
  return previous.length === next.length && previous.every(({ limit }, index) => {
    const other = next[index]?.limit;
    return other?.id === limit.id && other.label === limit.label && other.resetLabel === limit.resetLabel &&
      other.percentLabel === limit.percentLabel && other.percent === limit.percent;
  });
}

function UsageLimits({ title, limits }: { title: string; limits: UsageLimit[] }): React.JSX.Element {
  const [state, setState] = useUsageTransition(limits.map((limit, index) => ({ limit, spaced: index > 0 })), sameLimits, usageLimitRows);
  const section = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (state.phase !== 'changing' || !section.current) return;
    const element = section.current;
    const staged = element.querySelectorAll('[data-staging]');
    if (staged.length > 0) {
      element.getBoundingClientRect();
      for (const row of staged) row.removeAttribute('data-staging');
    }
    const sizes = element.getAnimations({ subtree: true }).filter((animation) => animation instanceof CSSTransition &&
      (animation.transitionProperty === 'grid-template-rows' || animation.transitionProperty === 'padding-top'));
    void Promise.allSettled(sizes.map((animation) => animation.finished)).then(() => {
      setState((current) => usageTransition(current, { type: 'finish', owner: state.owner }));
    });
  }, [state, setState]);

  return (
    <div ref={section} className="studio-usage-expand" data-empty={limits.length === 0 ? '' : undefined} aria-hidden={limits.length === 0} style={{ width: '100%' }}>
      <div>
        <VStack gap={4} style={{ paddingTop: 'var(--spacing-4)' }}>
          <Divider />
          <VStack gap={2} style={{ width: '100%' }}>
            <Text type="supporting" color="inherit">{title}</Text>
            <div style={{ width: '100%' }}>
              {usageLimitRows(state).map(({ limit, spaced, exit }) => {
                const joining = state.phase === 'changing' && state.previous.length > 0 && !exit &&
                  !state.previous.some((row) => row.limit.id === limit.id);
                return (
                  <div key={limit.id} className="studio-usage-expand studio-usage-row"
                    data-empty={exit === 'row' ? '' : undefined}
                    data-staging={joining ? '' : undefined}
                    data-spaced={spaced ? '' : undefined}
                    aria-hidden={exit !== undefined}
                  >
                    <div><LimitRow limit={limit} /></div>
                  </div>
                );
              })}
            </div>
          </VStack>
        </VStack>
      </div>
    </div>
  );
}

type UsageBodyProps = Pick<UsageMeterProps, 'account' | 'limitsTitle' | 'limits'> & {
  title: string;
  detail: string;
  consequence?: string;
  animate?: boolean;
};

export function UsageBody({ account, title, detail, consequence, limitsTitle, limits, animate = false }: UsageBodyProps): React.JSX.Element {
  return (
    <UsageMotion value={animate}>
      <style href="studio-usage-motion" precedence="default">{MOTION}</style>
      <VStack data-usage-surface={animate ? 'active' : 'rest'} data-replay-block="" gap={0} style={{ width: 216, padding: 'var(--spacing-4)', boxSizing: 'content-box' }}>
        <UsageTooltipBody title={title} detail={detail} {...(consequence === undefined ? {} : { consequence })} />
        {account === null ? null : <UsageLimits title={limitsTitle} limits={limits} />}
      </VStack>
    </UsageMotion>
  );
}

export function UsageMeter({
  account,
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
  const [surface, dispatch] = useReducer(usageSurface, { phase: 'closed', account });
  if (surface.account !== account) dispatch({ type: 'account-changed', account });
  const isOpen = surface.phase === 'pinned';
  const reduced = useSyncExternalStore(subscribeMotion, () => matchMedia('(prefers-reduced-motion: reduce)').matches, () => true);
  const accountKey = surface.account === undefined ? 'unscoped' : surface.account === null ? 'no-account' : `account:${surface.account}`;

  const body = (kind: UsageSurface['phase'], title: string, detail: string): React.JSX.Element => {
    const active = surface.phase === kind;
    const animate = active && !reduced;
    return (
      <UsageBody key={`${active}:${accountKey}`} animate={animate}
        {...(surface.account === undefined ? {} : { account: surface.account })}
        title={title} detail={detail} limitsTitle={limitsTitle} limits={limits}
        {...(tooltipConsequence === undefined ? {} : { consequence: tooltipConsequence })}
      />
    );
  };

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
        onOpenChange={(open) => dispatch({ type: open ? 'pin' : 'dismiss' })}
        hasCloseButton={false}
        style={{ padding: 0 }}
        label={label}
      >
        <Tooltip
          content={body('hover', tooltipTitle, tooltipDetail)}
          isEnabled={!isOpen}
          {...(isOpen ? { isOpen: false } : {})}
          onOpenChange={(open) => dispatch({ type: open ? 'hover-open' : 'hover-close' })}
          placement="above"
        >
          {trigger}
        </Tooltip>
      </Popover>
    </>
  );
}
