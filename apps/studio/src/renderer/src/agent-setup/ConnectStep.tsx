import { useCallback, useEffect, useState } from 'react';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import type { HarnessId, SetupEntryPoint } from '@studio/events';
import { AgentAppsSection, HarnessTile, type AgentAppsSectionProps } from '@studio/onboarding-ui';
import { Text } from '@astryxdesign/core/Text';
import { t } from '@studio/i18n';
import { markFor, type HarnessTileState } from '@studio/onboarding-ui/state';
import { OnboardingAccount, OnboardingDisplayHeading, OnboardingFooter, OnboardingHeading, OnboardingNotWorking, type SetupProgress } from '../onboarding/OnboardingParts.js';
import { OnboardingShell } from '../onboarding/OnboardingShell.js';
import { canContinue, skipsDetectedSetup } from './gate.js';
import { sendTelemetry } from '../canvas/telemetry.js';
import { TILE_GLYPHS } from './glyphs.js';
import { claudeTileState, codexTileState } from '../agents/mapping.js';
import { SetupDialogHost, setupStrings } from './SetupDialogHost.js';
import { useAgentSetupStore, type AgentSetupState } from './store.js';
import { useSettingsStore } from '../settings/store.js';
import { useFlag } from '../flags/store.js';
import { hasAgentApp, isLocalApp, refreshAgentApps, setUpAgentApps, useAgentAppsStore } from '../agent/agentApps.js';
import { agentAppGlyph } from '../agent/agentAppRows.js';
import type { AgentAppId } from '@studio/events';

const MARK_GROUPS: readonly (readonly [AgentAppId, ...AgentAppId[]])[] = [['claude-code'], ['codex'], ['claude-desktop']];

export type ConnectFacts = Pick<AgentSetupState, 'claude' | 'claudeSettled' | 'codex' | 'codexSignInAttempted' | 'touched'>;

interface ConnectFooterProps {
  hasBack?: boolean;
  onBack?: () => void;
  onSkip?: () => void;
  onNotWorking?: () => void;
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

export function connectProgress(tiles: readonly HarnessTileState[]): SetupProgress {
  const marks = tiles.map((tile) => ({ tile, mark: markFor(tile) }));
  if (marks.some(({ mark }) => mark === 'attention')) return 'failed';
  if (marks.some(({ tile, mark }) => tile.kind === 'harness' && tile.state !== 'idle' && mark !== 'connected')) return 'started';
  return marks.some(({ mark }) => mark === 'connected') ? 'done' : 'clean';
}

function SectionLabel({ children }: { children: string }): React.JSX.Element {
  return <Text type="supporting" weight="medium" color="secondary">{children}</Text>;
}

export function ConnectStepView({ facts, isContinueEnabled: enabled, onTap, onContinue, hasBack = false, onBack, onSkip, onNotWorking, aside, preferred, onMakePreferred, agentApps }: ConnectStepViewProps): React.JSX.Element {
  const strings = setupStrings().ui;
  const split = aside !== undefined;
  const claudeTile = claudeTileState(facts);
  const codexTile = codexTileState(facts);
  const hasChoice = [claudeTile, codexTile].filter((tile) => markFor(tile) === 'connected').length > 1;
  const preference = (harness: HarnessId): { isPreferred?: boolean; onMakePreferred?: () => void } =>
    !split || !hasChoice ? {} : { isPreferred: preferred === harness, ...(onMakePreferred ? { onMakePreferred: () => onMakePreferred(harness) } : {}) };
  return (
    <OnboardingShell data-testid="onboarding-agents" aside={aside} headerEnd={split ? <OnboardingAccount /> : undefined}>
      <VStack width="100%" gap={8} align="start">
        {split
          ? <OnboardingDisplayHeading title="onboarding.agents.title" {...(agentApps === undefined ? { subtitle: 'onboarding.agents.subtitle' as const } : {})} />
          : <OnboardingHeading title="onboarding.agents.title" subtitle="onboarding.agents.subtitle" />}
        {split && agentApps !== undefined ? (
          <VStack width="100%" gap={6}>
            <VStack width="100%" gap={2}>
              <SectionLabel>{t('onboarding.agents.subscriptions')}</SectionLabel>
              <HStack width="100%" align="stretch" data-testid="onboarding-agent-row" gap={0} style={{ flexDirection: 'column', border: '0.5px solid var(--color-border)', borderRadius: 12, overflow: 'hidden' }}>
                <HarnessTile tile={claudeTile} strings={strings} glyphs={TILE_GLYPHS} onSelect={() => onTap('claude')} {...preference('claude')} layout="row" testId="onboarding-tile-claude" />
                <HarnessTile tile={codexTile} strings={strings} glyphs={TILE_GLYPHS} onSelect={() => onTap('codex')} {...preference('codex')} layout="row" hasDivider testId="onboarding-tile-codex" />
              </HStack>
            </VStack>
            <VStack width="100%" gap={2}>
              <SectionLabel>{t('onboarding.agents.agentApps')}</SectionLabel>
              <AgentAppsSection {...agentApps} title={t('onboarding.agentApps.title')} buttonLabel={t(agentApps.isConnected ? 'onboarding.agents.manage' : 'onboarding.agentApps.connect')} />
            </VStack>
          </VStack>
        ) : (
          <HStack width="100%" align="stretch" data-testid="onboarding-agent-row"
            gap={split ? 0 : 2}
            style={split ? { flexDirection: 'column', border: '0.5px solid var(--color-border)', borderRadius: 12, overflow: 'hidden' } : undefined}>
            <HarnessTile tile={claudeTile} strings={strings} glyphs={TILE_GLYPHS} onSelect={() => onTap('claude')} {...preference('claude')} layout={split ? 'row' : 'tile'} testId="onboarding-tile-claude" />
            <HarnessTile tile={codexTile} strings={strings} glyphs={TILE_GLYPHS} onSelect={() => onTap('codex')} {...preference('codex')} layout={split ? 'row' : 'tile'} hasDivider={split} testId="onboarding-tile-codex" />
            <HarnessTile tile={{ kind: 'coming-soon', id: 'opencode' }} strings={strings} glyphs={TILE_GLYPHS} layout={split ? 'row' : 'tile'} hasDivider={split} testId="onboarding-tile-coming-soon-opencode" />
            <HarnessTile tile={{ kind: 'coming-soon', id: 'other' }} strings={strings} glyphs={TILE_GLYPHS} layout={split ? 'row' : 'tile'} hasDivider={split} testId="onboarding-tile-coming-soon-other" />
          </HStack>
        )}
        {onNotWorking === undefined ? null : <OnboardingNotWorking progress={connectProgress([claudeTile, codexTile])} onPress={onNotWorking} />}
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

export function ConnectStep({ entryPoint, onContinue, hasBack, onBack, onSkip, onNotWorking, aside, onOpenAgentApps }: ConnectStepProps): React.JSX.Element {
  const claude = useAgentSetupStore((s) => s.claude);
  const claudeSettled = useAgentSetupStore((s) => s.claudeSettled);
  const codex = useAgentSetupStore((s) => s.codex);
  const codexSignInAttempted = useAgentSetupStore((s) => s.codexSignInAttempted);
  const touched = useAgentSetupStore((s) => s.touched);
  const [open, setOpen] = useState<HarnessId | null>(null);
  const [first, setFirst] = useState<HarnessId | undefined>(undefined);
  const savedPreferred = useSettingsStore((s) => s.isPrimed ? s.harness : undefined);
  const setPreferred = useSettingsStore((s) => s.setHarness);

  const tap = useCallback(
    (harness: HarnessId): void => {
      if (skipsDetectedSetup(useAgentSetupStore.getState(), harness)) sendTelemetry({ event: 'agent_setup_skipped', properties: { provider: harness, entry_point: entryPoint } });
      setOpen(harness);
      const { tapClaude, tapCodex } = useAgentSetupStore.getState();
      void (harness === 'claude' ? tapClaude(entryPoint) : tapCodex());
    },
    [entryPoint],
  );
  const close = useCallback((): void => setOpen(null), []);

  const facts: ConnectFacts = { claude, claudeSettled, codex, codexSignInAttempted, touched };
  const connected = (['claude', 'codex'] as const).filter((harness) => markFor(harness === 'claude' ? claudeTileState(facts) : codexTileState(facts)) === 'connected');
  const firstConnected = connected[0];
  useEffect(() => {
    if (first === undefined && firstConnected !== undefined) setFirst(firstConnected);
  }, [first, firstConnected]);
  const preferred = savedPreferred !== undefined && connected.includes(savedPreferred) ? savedPreferred : first !== undefined && connected.includes(first) ? first : firstConnected;
  const isCloudOn = useFlag('cloudMcp');
  const appRows = useAgentAppsStore((s) => s.rows);
  const signIns = useAgentAppsStore((s) => s.signIns);
  const claudeChatGrant = useAgentAppsStore((s) => s.claudeChatGrant);
  const arrived = useAgentAppsStore((s) => s.arrived);
  const hasApp = useAgentAppsStore((s) => hasAgentApp({ ...s, isCloudOn }));
  useEffect(() => {
    void refreshAgentApps();
  }, []);
  const apps = setUpAgentApps({ rows: appRows, signIns, claudeChatGrant, isCloudOn });
  const agentApps = onOpenAgentApps !== undefined
    ? {
        marks: MARK_GROUPS.filter((group) => isCloudOn || isLocalApp(group[0])).map((group) => ({ glyph: agentAppGlyph(group[0]), isLive: group.some((id) => arrived.includes(id) || apps.includes(id)) })),
        isConnected: apps.length > 0,
        onPress: () => onOpenAgentApps(preferred),
      }
    : undefined;
  return (
    <>
      <ConnectStepView
        facts={facts}
        isContinueEnabled={canContinue(facts) || hasApp}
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
        {...(onNotWorking === undefined ? {} : { onNotWorking })}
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
    </>
  );
}
