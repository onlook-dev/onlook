import { useCallback, useEffect, useState } from 'react';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import type { HarnessId, SetupEntryPoint } from '@studio/events';
import { AgentAppsSection, HarnessTile, type AgentAppsSectionProps } from '@studio/onboarding-ui';
import { Text } from '@astryxdesign/core/Text';
import { t } from '@studio/i18n';
import { markFor } from '@studio/onboarding-ui/state';
import { studio } from '../bridge.js';
import { isOpenAiReady } from '../settings/openAiReady.js';
import { OnboardingAccount, OnboardingDisplayHeading, OnboardingFooter, OnboardingHeading } from '../onboarding/OnboardingParts.js';
import { OnboardingShell } from '../onboarding/OnboardingShell.js';
import { canContinue, skipsDetectedSetup } from './gate.js';
import { sendTelemetry } from '../canvas/telemetry.js';
import { TILE_GLYPHS } from './glyphs.js';
import { claudeTileState, codexTileState, openAiTileState } from '../agents/mapping.js';
import { OpenAiProviderDialog } from './OpenAiProviderDialog.js';
import { SetupDialogHost, setupStrings } from './SetupDialogHost.js';
import { useAgentSetupStore, type AgentSetupState } from './store.js';
import { useSettingsStore } from '../settings/store.js';
import { hasAgentApp, refreshAgentApps, setUpAgentApps, useAgentAppsStore, useAgentSetupOn } from '../agent/agentApps.js';
import { agentAppGlyph } from '../agent/agentAppRows.js';
import type { AgentAppId } from '@studio/events';

const MARK_GROUPS: readonly (readonly [AgentAppId, ...AgentAppId[]])[] = [['claude-code', 'claude-desktop'], ['codex'], ['antigravity']];

/** Main's answer, or not configured: a failed read must not hold the step. */
async function readOpenAiConfigured(): Promise<boolean> {
  try {
    return isOpenAiReady(await studio().openAiProvider());
  } catch {
    return false;
  }
}

export type ConnectFacts = Pick<AgentSetupState, 'claude' | 'claudeSettled' | 'codex' | 'codexSignInAttempted' | 'touched'> & {
  /** The OpenAI-compatible provider is configured: it has no sign-in state of its own. */
  openai: boolean;
};

interface ConnectFooterProps {
  hasBack?: boolean;
  onBack?: () => void;
  onSkip?: () => void;
}

export interface ConnectStepViewProps extends ConnectFooterProps {
  facts: ConnectFacts;
  isContinueEnabled: boolean;
  onTap: (harness: HarnessId) => void;
  onContinue: (preferred?: HarnessId) => void;
  aside?: React.ReactNode;
  preferred?: HarnessId;
  onMakePreferred?: (harness: HarnessId) => void;
  /** Splits the step into subscriptions and agent apps; absent, the step offers subscriptions alone. */
  agentApps?: Omit<AgentAppsSectionProps, 'title' | 'buttonLabel'>;
}

function SectionLabel({ children }: { children: string }): React.JSX.Element {
  return <Text type="supporting" weight="medium" color="secondary">{children}</Text>;
}

export function ConnectStepView({ facts, isContinueEnabled: enabled, onTap, onContinue, hasBack = false, onBack, onSkip, aside, preferred, onMakePreferred, agentApps }: ConnectStepViewProps): React.JSX.Element {
  const strings = setupStrings().ui;
  const split = aside !== undefined;
  const claudeTile = claudeTileState(facts);
  const codexTile = codexTileState(facts);
  const openAiTile = openAiTileState(facts.openai);
  const hasChoice = [claudeTile, codexTile, openAiTile].filter((tile) => markFor(tile) === 'connected').length > 1;
  const preference = (harness: HarnessId): { isPreferred?: boolean; onMakePreferred?: () => void } =>
    !split
      ? {}
      : {
          isPreferred: preferred === harness,
          ...(hasChoice && onMakePreferred !== undefined ? { onMakePreferred: () => onMakePreferred(harness) } : {}),
        };
  return (
    <OnboardingShell data-testid="onboarding-agents" aside={aside} headerEnd={split ? <OnboardingAccount /> : undefined}>
      <VStack width="100%" gap={8} align="start">
        {split
          ? <OnboardingDisplayHeading title="onboarding.agents.title" {...(agentApps === undefined ? { subtitle: 'onboarding.agents.subtitle' as const } : {})} />
          : <OnboardingHeading title="onboarding.agents.title" subtitle="onboarding.agents.subtitle" />}
        {split ? (
          <VStack width="100%" gap={6}>
            <VStack width="100%" gap={2}>
              <SectionLabel>{t('onboarding.agents.subscriptions')}</SectionLabel>
              <HStack width="100%" align="stretch" data-testid="onboarding-agent-row" gap={0} style={{ flexDirection: 'column', border: '0.5px solid var(--color-border)', borderRadius: 12, overflow: 'hidden' }}>
                <HarnessTile tile={claudeTile} strings={strings} glyphs={TILE_GLYPHS} onSelect={() => onTap('claude')} {...preference('claude')} layout="row" testId="onboarding-tile-claude" />
                <HarnessTile tile={codexTile} strings={strings} glyphs={TILE_GLYPHS} onSelect={() => onTap('codex')} {...preference('codex')} layout="row" hasDivider testId="onboarding-tile-codex" />
              </HStack>
            </VStack>
            <VStack width="100%" gap={2}>
              <SectionLabel>{t('onboarding.agents.other')}</SectionLabel>
              <HStack width="100%" align="stretch" data-testid="onboarding-other-providers" gap={0} style={{ flexDirection: 'column', border: '0.5px solid var(--color-border)', borderRadius: 12, overflow: 'hidden' }}>
                <HarnessTile tile={openAiTile} strings={strings} glyphs={TILE_GLYPHS} onSelect={() => onTap('openai')} {...preference('openai')} layout="row" testId="onboarding-tile-openai" />
              </HStack>
            </VStack>
            {agentApps === undefined ? null : (
              <VStack width="100%" gap={2}>
                <SectionLabel>{t('onboarding.agents.agentApps')}</SectionLabel>
                <AgentAppsSection {...agentApps} title={t('onboarding.agentApps.title')} buttonLabel={t(agentApps.isConnected ? 'onboarding.agents.manage' : 'onboarding.agentApps.connect')} />
              </VStack>
            )}
          </VStack>
        ) : (
          <HStack width="100%" align="stretch" data-testid="onboarding-agent-row" gap={2}>
            <HarnessTile tile={claudeTile} strings={strings} glyphs={TILE_GLYPHS} onSelect={() => onTap('claude')} layout="tile" testId="onboarding-tile-claude" />
            <HarnessTile tile={codexTile} strings={strings} glyphs={TILE_GLYPHS} onSelect={() => onTap('codex')} layout="tile" testId="onboarding-tile-codex" />
            <HarnessTile tile={{ kind: 'coming-soon', id: 'opencode' }} strings={strings} glyphs={TILE_GLYPHS} layout="tile" testId="onboarding-tile-coming-soon-opencode" />
            <HarnessTile tile={openAiTile} strings={strings} glyphs={TILE_GLYPHS} onSelect={() => onTap('openai')} layout="tile" testId="onboarding-tile-openai" />
          </HStack>
        )}
      </VStack>
      <OnboardingFooter
        hasBack={hasBack}
        {...(onBack === undefined ? {} : { onBack })}
        {...(onSkip === undefined ? {} : { onSkip })}
        isContinueEnabled={enabled}
        onContinue={onContinue}
      />
    </OnboardingShell>
  );
}

export interface ConnectStepProps extends ConnectFooterProps {
  entryPoint: SetupEntryPoint;
  onContinue: (preferred?: HarnessId) => void;
  aside?: React.ReactNode;
  /** Connect on the agent apps row; absent, the step offers subscriptions alone. */
  onOpenAgentApps?: (preferred?: HarnessId) => void;
}

export function ConnectStep({ entryPoint, onContinue, hasBack, onBack, onSkip, aside, onOpenAgentApps }: ConnectStepProps): React.JSX.Element {
  const claude = useAgentSetupStore((s) => s.claude);
  const claudeSettled = useAgentSetupStore((s) => s.claudeSettled);
  const codex = useAgentSetupStore((s) => s.codex);
  const codexSignInAttempted = useAgentSetupStore((s) => s.codexSignInAttempted);
  const touched = useAgentSetupStore((s) => s.touched);
  const [open, setOpen] = useState<HarnessId | null>(null);
  const [openAiOpen, setOpenAiOpen] = useState(false);
  const [openAiConfigured, setOpenAiConfigured] = useState(false);
  const [first, setFirst] = useState<HarnessId | undefined>(undefined);
  const savedPreferred = useSettingsStore((s) => s.isPrimed ? s.harness : undefined);
  const setPreferred = useSettingsStore((s) => s.setHarness);

  useEffect(() => {
    let live = true;
    void readOpenAiConfigured().then((configured) => { if (live) setOpenAiConfigured(configured); });
    return () => { live = false; };
  }, []);

  const tap = useCallback(
    (harness: HarnessId): void => {
      if (harness === 'openai') {
        setOpenAiOpen(true);
        return;
      }
      if (skipsDetectedSetup(useAgentSetupStore.getState(), harness)) sendTelemetry({ event: 'agent_setup_skipped', properties: { provider: harness, entry_point: entryPoint } });
      setOpen(harness);
      const { tapClaude, tapCodex } = useAgentSetupStore.getState();
      if (harness === 'claude') void tapClaude(entryPoint);
      else if (harness === 'codex') void tapCodex();
    },
    [entryPoint],
  );
  const close = useCallback((): void => setOpen(null), []);

  const facts: ConnectFacts = { claude, claudeSettled, codex, codexSignInAttempted, touched, openai: openAiConfigured };
  const connected: HarnessId[] = [
    ...(['claude', 'codex'] as const).filter((harness) => markFor(harness === 'claude' ? claudeTileState(facts) : codexTileState(facts)) === 'connected'),
    ...(openAiConfigured ? (['openai'] as const) : []),
  ];
  const firstConnected = connected[0];
  useEffect(() => {
    if (first === undefined && firstConnected !== undefined) setFirst(firstConnected);
  }, [first, firstConnected]);
  const preferred = savedPreferred !== undefined && connected.includes(savedPreferred) ? savedPreferred : first !== undefined && connected.includes(first) ? first : firstConnected;
  const isAgentSetupOn = useAgentSetupOn();
  const appRows = useAgentAppsStore((s) => s.rows);
  const signIns = useAgentAppsStore((s) => s.signIns);
  const claudeChatGrant = useAgentAppsStore((s) => s.claudeChatGrant);
  const arrived = useAgentAppsStore((s) => s.arrived);
  const hasApp = useAgentAppsStore((s) => hasAgentApp(s));
  useEffect(() => {
    if (isAgentSetupOn) void refreshAgentApps();
  }, [isAgentSetupOn]);
  const apps = setUpAgentApps({ rows: appRows, signIns, claudeChatGrant });
  const agentApps = isAgentSetupOn && onOpenAgentApps !== undefined
    ? {
        marks: MARK_GROUPS.map((group) => ({ glyph: agentAppGlyph(group[0]), isLive: group.some((id) => arrived.includes(id) || apps.includes(id)) })),
        isConnected: apps.length > 0,
        onPress: () => onOpenAgentApps(preferred),
      }
    : undefined;
  return (
    <>
      <ConnectStepView
        facts={facts}
        isContinueEnabled={canContinue(facts, openAiConfigured) || (isAgentSetupOn && hasApp)}
        onTap={tap}
        onContinue={() => onContinue(preferred)}
        aside={aside}
        {...(preferred === undefined ? {} : { preferred })}
        onMakePreferred={(harness) => {
          void setPreferred(harness);
        }}
        {...(hasBack === undefined ? {} : { hasBack })}
        {...(onBack === undefined ? {} : { onBack })}
        {...(onSkip === undefined ? {} : { onSkip })}
        {...(agentApps === undefined ? {} : { agentApps })}
      />
      {open === null ? null : (
        <SetupDialogHost
          key={open}
          harness={open}
          entryPoint={entryPoint}
          onClose={close}
          onSwitchHarness={() => tap(open === 'claude' ? 'codex' : 'claude')}
        />
      )}
      {openAiOpen ? (
        <OpenAiProviderDialog
          isOpen
          onClose={() => setOpenAiOpen(false)}
          onConfigured={setOpenAiConfigured}
        />
      ) : null}
    </>
  );
}
