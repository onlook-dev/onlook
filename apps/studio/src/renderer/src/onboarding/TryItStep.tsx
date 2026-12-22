import type { ReactNode } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { t } from '@studio/i18n';
import { agentAppName } from '../agent/agentAppRows.js';
import { useAgentAppsStore } from '../agent/agentApps.js';
import { OnboardingAccount } from './OnboardingParts.js';
import { OnboardingShell } from './OnboardingShell.js';

const TITLE = { margin: 0, fontSize: 32, lineHeight: 1.15, letterSpacing: '-0.02em', fontWeight: 'var(--font-weight-normal)', color: 'var(--color-text-primary)', textWrap: 'balance' } as const;

function useDoneTitle(): string | undefined {
  const hasAnyCalled = useAgentAppsStore((state) => state.hasAnyCalled);
  const firstCaller = useAgentAppsStore((state) => state.firstCaller);
  if (!hasAnyCalled) return undefined;
  return firstCaller === null ? t('onboarding.tryIt.doneAnyAgent') : t('onboarding.tryIt.done', { app: agentAppName(firstCaller) });
}

export interface TryItStepProps {
  onBack: () => void;
  onDone: () => void;
}

/** Asks the person to ask their agent; the first tool call from any agent turns it into the way on. */
export function TryItStep({ onBack, onDone }: TryItStepProps): React.JSX.Element {
  const doneTitle = useDoneTitle();
  return <TryItStepView doneTitle={doneTitle} onBack={onBack} onDone={onDone} />;
}

export interface TryItStepViewProps extends TryItStepProps {
  /** Set once an agent has called; the step waits without it. */
  doneTitle?: string | undefined;
}

export function TryItStepView({ doneTitle, onBack, onDone }: TryItStepViewProps): React.JSX.Element {
  return (
    <OnboardingShell data-testid="onboarding-try-it" headerEnd={<OnboardingAccount />}>
      <VStack width="100%" gap={8} align="start" data-testid="try-it" data-state={doneTitle === undefined ? 'waiting' : 'done'}>
        <h1 data-testid="onboarding-heading" style={TITLE}>{doneTitle ?? t('onboarding.tryIt.waiting')}</h1>
      </VStack>
      <HStack width="100%" justify="between" align="center">
        <Button label={t('onboarding.back')} variant="secondary" size="md" onClick={onBack} data-testid="onboarding-back" />
        {doneTitle === undefined
          ? <Button label={t('onboarding.skip')} variant="ghost" size="md" onClick={onDone} data-testid="onboarding-skip" />
          : <Button label={t('onboarding.continue')} variant="primary" size="md" onClick={onDone} data-testid="onboarding-continue" />}
      </HStack>
    </OnboardingShell>
  );
}

const CHAT = { surface: '#1b1b1c', bubble: '#2c2c2e', text: '#ececec', quiet: '#8e8e93', line: 'rgba(255,255,255,0.1)' } as const;

function Bubble({ children, isPerson }: { children: ReactNode; isPerson: boolean }): React.JSX.Element {
  return (
    <div style={{ alignSelf: isPerson ? 'flex-end' : 'flex-start', maxWidth: '80%', padding: isPerson ? '8px 12px' : 0, borderRadius: 14, background: isPerson ? CHAT.bubble : 'transparent', color: CHAT.text, fontSize: 13, lineHeight: 1.5 }}>
      {children}
    </div>
  );
}

/** Any agent chat app beside Onlook: the question asked, then the agent at work in the chat and its cursor on the canvas. */
export function TryItAside({ scene }: { scene: ReactNode }): React.JSX.Element {
  const isDone = useAgentAppsStore((state) => state.hasAnyCalled);
  const firstCaller = useAgentAppsStore((state) => state.firstCaller);
  return <TryItAsideView scene={scene} isDone={isDone} name={firstCaller === null ? undefined : agentAppName(firstCaller)} />;
}

export function TryItAsideView({ scene, isDone, name }: { scene: ReactNode; isDone: boolean; name?: string | undefined }): React.JSX.Element {
  return (
    <div aria-hidden="true" data-testid="try-it-aside" data-done={isDone ? 'true' : 'false'} style={{ position: 'relative', width: '100%', height: '100%', overflow: 'hidden', background: 'linear-gradient(to top, #e4ebf3 0%, #1a1d22 100%)' }}>
      <div style={{ position: 'absolute', inset: 0 }}>{scene}</div>
      {isDone ? (
        <div style={{ position: 'absolute', left: '64%', top: '42%', zIndex: 4 }}>
          <svg width="20" height="22" viewBox="0 0 20 22"><path d="M2 2 L17 11 L10 12.5 L6.5 19 Z" fill="var(--color-icon-teal)" stroke="#fff" strokeWidth="1.4" strokeLinejoin="round" /></svg>
          {name === undefined ? null : <span style={{ position: 'absolute', left: 16, top: 18, background: 'var(--color-icon-teal)', color: '#000', fontSize: 11, padding: '2px 7px', borderRadius: 6, whiteSpace: 'nowrap' }}>{name}</span>}
        </div>
      ) : null}
      <div style={{ position: 'absolute', left: '6%', bottom: '8%', width: '46%', borderRadius: 14, background: CHAT.surface, boxShadow: '0 24px 60px rgba(0,0,0,0.55)', border: `var(--border-width) solid ${CHAT.line}`, overflow: 'hidden', zIndex: 3 }}>
        <HStack gap={1.5} align="center" style={{ height: 28, paddingInline: 12, borderBottom: `var(--border-width) solid ${CHAT.line}` }}>
          {['#ff5f57', '#febc2e', '#28c840'].map((color) => <span key={color} style={{ width: 9, height: 9, borderRadius: '50%', background: color }} />)}
        </HStack>
        <VStack gap={3} style={{ padding: 14 }}>
          <Bubble isPerson>{t('onboarding.tryIt.example')}</Bubble>
          {isDone ? (
            <Bubble isPerson={false}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '3px 8px', borderRadius: 8, border: `var(--border-width) solid ${CHAT.line}`, color: CHAT.quiet, fontSize: 12 }}>
                <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--color-icon-teal)' }} />
                onlook
              </span>
            </Bubble>
          ) : (
            <span style={{ display: 'flex', gap: 4, paddingBlock: 6 }}>
              {[0, 1, 2].map((dot) => <span key={dot} style={{ width: 5, height: 5, borderRadius: '50%', background: CHAT.quiet }} />)}
            </span>
          )}
          <div style={{ height: 30, borderRadius: 10, border: `var(--border-width) solid ${CHAT.line}` }} />
        </VStack>
      </div>
    </div>
  );
}
