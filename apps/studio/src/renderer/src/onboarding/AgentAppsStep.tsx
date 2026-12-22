import { useCallback, useLayoutEffect, useRef } from 'react';
import { VStack } from '@astryxdesign/core/Layout';
import { AgentAppGroup, AgentAppPromptRow, AgentApps } from '@studio/onboarding-ui';
import { AgentAppsPanel } from '../agent/AgentAppsPanel.js';
import { useAgentSetupSurface, usePromptRowProps, useServerMissing } from '../agent/agentAppRows.js';
import { hasAgentApp, useAgentAppsStore } from '../agent/agentApps.js';
import { useFlag } from '../flags/store.js';
import { OnboardingAccount, OnboardingDisplayHeading, OnboardingFooter, OnboardingNotWorking } from './OnboardingParts.js';
import { agentAppsProgress } from './notWorking.js';
import { OnboardingShell } from './OnboardingShell.js';

/** Focus-ring room on each side, added back to the width so the list's edges meet the footer's. */
const RING_ROOM = 4;
/** The house scroll-edge fade (the chat's connector row). */
const EDGE_FADE = 32;
// The heading breaks only at spaces, so Chinese never splits a word (添/加) when it wraps; MachineStep's short-window rhythm, so the two top-anchored steps sit alike at the window's 600px floor. An edge fades only while more of the list lies past it, and keyboard focus scrolls clear of the fade.
const COLUMN_RULES = `.agent-apps-column{scroll-padding-block:${EDGE_FADE}px}.agent-apps-column h1{word-break:keep-all;overflow-wrap:anywhere}.agent-apps-column[data-tight="true"]{gap:var(--spacing-6) !important}@media (max-height:720px){.agent-apps-column,.agent-apps-column[data-tight]{margin-top:0 !important;gap:var(--spacing-3) !important}}.agent-apps-column[data-more-below="true"]{mask-image:linear-gradient(to bottom,black calc(100% - ${EDGE_FADE}px),transparent)}.agent-apps-column[data-more-above="true"]{mask-image:linear-gradient(to top,black calc(100% - ${EDGE_FADE}px),transparent)}.agent-apps-column[data-more-above="true"][data-more-below="true"]{mask-image:linear-gradient(to bottom,transparent,black ${EDGE_FADE}px,black calc(100% - ${EDGE_FADE}px),transparent)}`;

/** How far the heading sits below the column's top; set by placeBlock. */
const DROP = '--agent-apps-drop';

/** The neighbours' heading-to-content gap (ConnectStep, ImportSourceChooser), and the step down taken only where the open prompt would not fit under it. */
const GAP = 32;
const GAP_TIGHT = 24;
const COMPACT = '(max-height:720px)';

const height = (el: Element): number => el.getBoundingClientRect().height;

/** What opening the prompt adds below its row: the well and its inset, read off a row drawn open. */
function promptGrowth(promptRow: Element | null): number {
  const row = promptRow?.firstElementChild;
  return promptRow === null || row === null || row === undefined ? 0 : height(promptRow) - height(row);
}

/**
 * Centres the heading and list between the wordmark and the footer, as the neighbouring steps sit, but
 * never lower than leaves room for the prompt to open below: the drop is worked out from the closed
 * list and the prompt's measured growth, so opening it moves nothing above it.
 */
function placeBlock(column: HTMLElement): void {
  const shell = column.parentElement;
  const wordmark = shell?.querySelector('[data-testid="onboarding-wordmark"]');
  const footer = shell?.querySelector('[data-testid="onboarding-footer"]');
  const heading = column.querySelector('[data-testid="onboarding-heading"]');
  const list = column.querySelector('[data-testid="agent-app-list"]');
  const end = column.querySelector('[data-testid="onboarding-not-working"]') ?? list;
  const room = column.querySelector('.agent-apps-room [data-open]');
  if (!wordmark || !footer || !heading || !list) return;
  const box = column.getBoundingClientRect();
  const innerTop = box.top + RING_ROOM;
  const space = box.bottom - RING_ROOM - innerTop;
  const growth = promptGrowth(room);
  const gapNow = Number.parseFloat(getComputedStyle(column).rowGap) || 0;
  const bare = (end ?? list).getBoundingClientRect().bottom - heading.getBoundingClientRect().top - promptGrowth(list.querySelector('[data-open="true"]')) - gapNow;
  const isCompact = window.matchMedia(COMPACT).matches;
  const isTight = !isCompact && bare + GAP + growth > space;
  if (column.dataset['tight'] !== String(isTight)) column.dataset['tight'] = String(isTight);
  const closed = bare + (isCompact ? gapNow : isTight ? GAP_TIGHT : GAP);
  const centred = (wordmark.getBoundingClientRect().bottom + footer.getBoundingClientRect().top - closed) / 2 - innerTop;
  const fits = space - closed - growth;
  const drop = Math.max(0, Math.floor(Math.min(centred, fits)));
  if (column.style.getPropertyValue(DROP) !== `${String(drop)}px`) column.style.setProperty(DROP, `${String(drop)}px`);
}

/** The prompt row drawn open, unseen and taking no space, so its growth is known before anyone opens it. */
function PromptRoom(): React.JSX.Element {
  const prompt = usePromptRowProps();
  const unlabel = useCallback((node: HTMLElement | null) => {
    for (const el of node?.querySelectorAll('[data-testid]') ?? []) el.removeAttribute('data-testid');
  }, []);
  return (
    <div ref={unlabel} className="agent-apps-room" aria-hidden="true" inert style={{ position: 'absolute', top: 0, insetInline: RING_ROOM, height: 0, overflow: 'hidden', visibility: 'hidden' }}>
      <AgentApps density="onboarding">
        <AgentAppGroup>
          <AgentAppPromptRow {...prompt} isOpen isCopied={false} hasDivider />
        </AgentAppGroup>
      </AgentApps>
    </div>
  );
}

/** How far the list's own edge lies past the visible part; the ring room around it is empty and never counts. */
function hiddenBelow(column: HTMLElement): number {
  return column.scrollHeight - RING_ROOM - (column.scrollTop + column.clientHeight);
}

function markEdges(column: HTMLElement): void {
  column.dataset['moreBelow'] = String(hiddenBelow(column) > 1);
  column.dataset['moreAbove'] = String(column.scrollTop > RING_ROOM);
}

/** The well's top padding and its first line (12 + 20.8): enough to show it opened; the rest reads through the fade and one scroll away. */
const PROMPT_PEEK = 33;

/** Scrolls only when less than PROMPT_PEEK of the opened well would show clear of the fade, and only that far, so the rest stays put. */
function revealOpened(column: HTMLElement, row: HTMLElement): void {
  const well = row.children.length > 1 ? row.lastElementChild : null;
  if (well === null) return;
  const clearBottom = column.getBoundingClientRect().bottom - RING_ROOM - (hiddenBelow(column) > 1 ? EDGE_FADE : 0);
  const shown = clearBottom - well.getBoundingClientRect().top;
  if (shown < PROMPT_PEEK) column.scrollTop += PROMPT_PEEK - shown + EDGE_FADE;
}

export interface AgentAppsStepProps {
  aside?: React.ReactNode;
  onBack: () => void;
  onContinue: () => void;
  onNotWorking?: () => void;
}

/** Centred like its neighbours where the open prompt still fits below, else top-anchored and scrolling on its own. */
export function AgentAppsStep({ aside, onBack, onContinue, onNotWorking }: AgentAppsStepProps): React.JSX.Element {
  useAgentSetupSurface('onboarding');
  const isCloudOn = useFlag('cloudMcp');
  const hasApp = useAgentAppsStore((state) => hasAgentApp({ ...state, isCloudOn }));
  const isServerMissing = useServerMissing();
  const progress = useAgentAppsStore((state) => agentAppsProgress({ ...state, isCloudOn }));
  const column = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = column.current;
    if (node === null) return undefined;
    const mark = (): void => markEdges(node);
    const sized = new ResizeObserver(() => {
      placeBlock(node);
      mark();
    });
    sized.observe(node);
    for (const child of node.children) sized.observe(child);
    const room = node.querySelector('.agent-apps-room [data-open]');
    if (room !== null) sized.observe(room);
    // A mutation callback runs before the frame paints, so the prompt arrives already in view.
    const opened = new MutationObserver((changes) => {
      for (const change of changes) {
        const row = change.target as HTMLElement;
        if (row.dataset['open'] === 'true') revealOpened(node, row);
      }
      mark();
    });
    opened.observe(node, { subtree: true, attributes: true, attributeFilter: ['data-open'] });
    const joined = new MutationObserver((changes) => {
      for (const change of changes) for (const child of change.addedNodes) if (child instanceof Element) sized.observe(child);
      placeBlock(node);
      mark();
    });
    joined.observe(node, { childList: true });
    node.addEventListener('scroll', mark, { passive: true });
    placeBlock(node);
    mark();
    return () => {
      sized.disconnect();
      opened.disconnect();
      joined.disconnect();
      node.removeEventListener('scroll', mark);
    };
  }, []);
  return (
    <OnboardingShell data-testid="onboarding-agent-apps" aside={aside} headerEnd={aside === undefined ? undefined : <OnboardingAccount />}>
      <style href="agent-apps-column" precedence="medium">{COLUMN_RULES}</style>
      <VStack ref={column} gap={8} align="start" className="agent-apps-column" style={{ position: 'relative', width: `calc(100% + ${RING_ROOM * 2}px)`, flex: 1, minHeight: 0, overflowY: 'auto', padding: RING_ROOM, paddingTop: `calc(${String(RING_ROOM)}px + var(${DROP}, 0px))`, marginInline: -RING_ROOM, marginTop: 'var(--spacing-5)', marginBottom: 'var(--spacing-4)' }}>
        <OnboardingDisplayHeading title="onboarding.agentApps.heading" />
        <AgentAppsPanel density="onboarding" />
        {onNotWorking === undefined ? null : <OnboardingNotWorking progress={progress} onPress={onNotWorking} />}
        {isServerMissing ? null : <PromptRoom />}
      </VStack>
      <OnboardingFooter hasBack onBack={onBack} isContinueEnabled={hasApp || isServerMissing} onContinue={onContinue} />
    </OnboardingShell>
  );
}
