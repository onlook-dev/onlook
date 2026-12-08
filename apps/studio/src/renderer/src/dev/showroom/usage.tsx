import { useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import {
  UsageMeter,
  UsageTooltipBody,
  usageSeverity,
  type UsageLimit,
  type UsageMeterProps,
} from '@studio/chat-ui';

import { Focused, isTargeted, type Category, type Gallery } from './Showroom.js';
import { planLimits } from '../../chat/limitCopy.js';

const LIMITS: UsageLimit[] = planLimits([
  { kind: 'five_hour', usedPercent: 32, resetsAt: Date.parse('2030-01-02T12:00:00Z') / 1000 },
  { kind: 'seven_day', usedPercent: 30, resetsAt: Date.parse('2030-01-07T12:00:00Z') / 1000 },
  { kind: 'seven_day_opus', usedPercent: 7, resetsAt: Date.parse('2030-01-07T12:00:00Z') / 1000 },
  { kind: 'seven_day_oauth_apps', usedPercent: 12, resetsAt: Date.parse('2030-01-07T12:00:00Z') / 1000 },
]);

const WINDOW_K = 200;

/** Mirrors the catalog's `chat.usage.title.*` / `chat.usage.consequence.*` split. */
const COPY: Record<string, { title: string; consequence?: string }> = {
  calm: { title: 'Context window' },
  warn: { title: 'Context filling up', consequence: 'Start a new chat for higher quality responses.' },
  critical: {
    title: 'Context almost full',
    consequence: 'Start a new chat for higher quality responses.',
  },
};

function reading(percent: number): string {
  return `${percent}% used · ${Math.round((percent / 100) * WINDOW_K)}k of ${WINDOW_K}k tokens`;
}

function meter(percent: number, extra?: Partial<UsageMeterProps>): UsageMeterProps {
  const copy = COPY[usageSeverity(percent)] ?? COPY.calm;
  return {
    percent,
    label: 'Context and plan usage',
    tooltipTitle: copy?.title ?? 'Context window',
    tooltipDetail: reading(percent),
    ...(copy?.consequence ? { tooltipConsequence: copy.consequence } : {}),
    contextTitle: 'Context window',
    contextDetail: reading(percent),
    limitsTitle: 'Plan usage limits',
    limits: [],
    ...extra,
  };
}

/** The composer's own ground, so the ring is judged on the surface it sits on, not the page. */
function Ground({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <HStack
      vAlign="center"
      style={{
        gap: 'var(--spacing-3)',
        padding: 'var(--spacing-3)',
        borderRadius: 'var(--radius-container)',
        background: 'var(--color-background-card)',
      }}
    >
      {children}
    </HStack>
  );
}

function Series({ steps }: { steps: number[] }): React.JSX.Element {
  return (
    <Ground>
      {steps.map((percent) => (
        <VStack key={percent} gap={1} style={{ alignItems: 'center' }}>
          <UsageMeter {...meter(percent)} />
          <Text type="supporting" color="secondary">
            {`${percent}%`}
          </Text>
        </VStack>
      ))}
    </Ground>
  );
}

/** Astryx paints the real tooltip; this is only its ink, on the ground it lands on. */
function TooltipSkin({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <VStack
      gap={0}
      style={{
        padding: 'var(--spacing-1-5) var(--spacing-2)',
        borderRadius: 'var(--radius-element)',
        background: 'var(--color-background-gray)',
        color: 'var(--color-text-primary)',
        width: 'max-content',
      }}
    >
      {children}
    </VStack>
  );
}

function TooltipStory({ percent }: { percent: number }): React.JSX.Element {
  /* The same props the ring below is given, so the hover and the ring cannot drift. */
  const props = meter(percent);
  return (
    <VStack gap={2} style={{ alignItems: 'flex-start' }}>
      <TooltipSkin>
        <UsageTooltipBody
          title={props.tooltipTitle}
          detail={props.tooltipDetail}
          {...(props.tooltipConsequence ? { consequence: props.tooltipConsequence } : {})}
        />
      </TooltipSkin>
      <Ground>
        <UsageMeter {...meter(percent)} />
        <Text type="supporting" color="secondary">
          {`${percent}% · ${usageSeverity(percent)}`}
        </Text>
      </Ground>
    </VStack>
  );
}

function PanelStory({ id, percent, count, surface = 'panel', advice }: { id: string; percent: number; count: number; surface?: 'panel' | 'hover' | 'focus'; advice?: boolean }): React.JSX.Element {
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!isTargeted(id)) return;
    const trigger = root.current?.querySelector<HTMLButtonElement>('[data-testid="chat-usage-meter"]');
    if (surface === 'panel') trigger?.click();
    if (surface === 'hover') trigger?.dispatchEvent(new MouseEvent('mouseenter'));
  }, [id, surface]);
  return (
    <div ref={root} style={{ width: 280, height: 400, display: 'flex', alignItems: 'flex-end', justifyContent: 'flex-end' }}>
      <Focused {...(surface === 'focus' && isTargeted(id) ? { selector: '[data-testid="chat-usage-meter"]' } : {})}>
        <Ground>
          <UsageMeter {...meter(percent, { limits: LIMITS.slice(0, count), ...(advice === undefined ? {} : { tooltipConsequence: advice ? COPY.critical?.consequence : undefined }) })} />
        </Ground>
      </Focused>
    </div>
  );
}

function TransitionStory(): React.JSX.Element {
  const [percent, setPercent] = useState(40);
  const count = percent === 40 ? 0 : percent === 78 ? 1 : 4;
  const limits = LIMITS.slice(0, count).map((limit) => {
    const value = (limit.percent ?? 0) + (percent === 92 ? 40 : 0);
    return { ...limit, percent: value, percentLabel: `${value}%` };
  });
  return (
    <HStack gap={6} style={{ width: 560, height: 400, alignItems: 'flex-end', justifyContent: 'space-between', paddingBottom: 'var(--spacing-12)' }} onKeyDown={(event) => {
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
      event.preventDefault();
      setPercent((current) => event.key === 'ArrowRight' ? (current === 40 ? 78 : 92) : (current === 92 ? 78 : 40));
    }}>
      <VStack gap={2} style={{ alignSelf: 'flex-start' }}>
        {[40, 78, 92].map((value) => <Button key={value} label={`${value}%`} onClick={() => setPercent(value)} />)}
      </VStack>
      <Ground><UsageMeter {...meter(percent, { limits })} /></Ground>
    </HStack>
  );
}

const CATEGORIES: Category[] = [
  {
    id: 'ring',
    title: 'The ring, as context fills',
    stories: [
      {
        id: 'usage-ring-empty',
        title: 'Nothing reported yet',
        note: 'A fresh session: the runtime reports tokens only on a settled turn, so the track is bare rather than a zero we cannot vouch for.',
        render: () => <Series steps={[0]} />,
      },
      {
        id: 'usage-ring-series',
        title: 'The fill, end to end',
        note: 'The low end is the hard one — a few degrees of arc has to read as a start, not a rendering artefact.',
        render: () => <Series steps={[5, 15, 30, 50, 70, 85, 95, 100]} />,
      },
    ],
  },
  {
    id: 'tooltip',
    title: 'The hover, at each state',
    stories: [
      {
        id: 'usage-tooltip-calm',
        title: 'Calm — under 70%',
        note: 'The reading and nothing else. There is nothing to warn about, so the meter stays quiet and grey.',
        render: () => <TooltipStory percent={40} />,
      },
      {
        id: 'usage-tooltip-warn',
        title: 'Filling — 70% and up',
        note: 'The consequence line appears: what the runtime is about to do to the conversation.',
        render: () => <TooltipStory percent={78} />,
      },
      {
        id: 'usage-tooltip-critical',
        title: 'Almost full — 90% and up',
        note: 'The context reading stays neutral, even near capacity.',
        render: () => <TooltipStory percent={95} />,
      },
    ],
  },
  {
    id: 'panel',
    title: 'The panel',
    stories: [
      { id: 'usage-transitions', title: 'Context transitions', note: 'Open the menu, then use the arrow keys to change context and plan limits.', render: () => <TransitionStory /> },
      ...[40, 78, 92].flatMap((percent) => [0, 1, 4].map((count) => {
        const id = `usage-panel-${usageSeverity(percent)}-${count}`;
        return {
          id,
          title: `${percent}% context · ${count === 0 ? 'context only' : count === 1 ? 'one limit' : 'four limits'}`,
          note: 'The open menu at the 280px minimum Project Chat width. Select this story to open it.',
          render: () => <PanelStory id={id} percent={percent} count={count} />,
        };
      })),
      ...[40, 78, 92].flatMap((percent) => [0, 1, 4].flatMap((count) => [false, true].map((advice) => {
        const id = `usage-balance-${percent}-${count}-${advice ? 'advice' : 'quiet'}`;
        return {
          id,
          title: `${percent}% · ${count} limits · ${advice ? 'with advice' : 'without advice'}`,
          note: 'The same context block, with and without the optional consequence.',
          render: () => <PanelStory id={id} percent={percent} count={count} advice={advice} />,
        };
      }))),
      {
        id: 'usage-panel-context-only',
        title: 'Context only',
        note: 'When no plan limits are reported, the panel shows only context. Press the ring.',
        render: () => (
          <Ground>
            <UsageMeter {...meter(40)} />
          </Ground>
        ),
      },
      {
        id: 'usage-panel-with-limits',
        title: 'With plan limits',
        note: 'Claude plan windows use the same projection and rows as Project Chat. Press the ring.',
        render: () => (
          <Ground>
            <UsageMeter {...meter(40, { limits: LIMITS })} />
          </Ground>
        ),
      },
      {
        id: 'usage-panel-full',
        title: 'Near the limit',
        note: 'Both readings high at once, which is when a user actually opens this.',
        render: () => (
          <Ground>
            <UsageMeter
              {...meter(92, {
                limits: LIMITS.map((limit) => ({
                  ...limit,
                  ...(limit.percent === undefined ? {} : {
                    percent: Math.min(100, limit.percent + 60),
                    percentLabel: `${Math.min(100, limit.percent + 60)}%`,
                  }),
                })),
              })}
            />
          </Ground>
        ),
      },
    ],
  },
  {
    id: 'limits-hover',
    title: 'Plan limits on hover and focus',
    stories: [
      ...[40, 78, 92].flatMap((percent) => [1, 4].map((count) => {
        const id = `usage-hover-${usageSeverity(percent)}-${count}`;
        return {
          id,
          title: `${percent}% context · ${count === 1 ? 'one limit' : 'four limits'} · hover`,
          render: () => <PanelStory id={id} percent={percent} count={count} surface="hover" />,
        };
      })),
      {
        id: 'usage-focus-critical-4',
        title: 'Keyboard focus · four limits',
        render: () => <PanelStory id="usage-focus-critical-4" percent={92} count={4} surface="focus" />,
      },
    ],
  },
];

export const USAGE_GALLERY: Gallery = {
  id: 'usage',
  title: 'Usage meter',
  subtitle: 'The composer ring — props in, pixels out. No session, no SDK, no plan.',
  categories: CATEGORIES,
};
