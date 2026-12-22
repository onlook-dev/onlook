import { useEffect, useRef, useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { t } from '@studio/i18n';
import { AgentAppPromptRow, AgentAppRow, AgentApps, AgentAppsLink, AgentAppsTag, type AgentAppRowProps } from '@studio/onboarding-ui';
import { quietPromptRow, setupGuideLink, useAgentAppRows, useAgentSetupSurface, useLocalServerFailureNotice, useLocalSignInRows, useOtherAgentRows, usePromptRowProps, useServerMissing } from '../agent/agentAppRows.js';
import { loadAgentAccess, useAgentAccessStore } from '../agent/agentAccess.js';
import { useAgentAppsStore } from '../agent/agentApps.js';
import { useFlag } from '../flags/store.js';
import { SettingsSection } from './rows.js';
import { clearSettingsFocus, useSettingsDialogStore } from './settingsDialogStore.js';

/** The dialog keeps its content mounted while closed, in every tab. */
export function useSettingsAgentSetupSurface(): void {
  useAgentSetupSurface(useSettingsDialogStore((state) => (!state.isOpen ? null : state.source === 'agent-setup-card' ? 'projects' : 'settings')));
}

function rowsOf(rows: readonly AgentAppRowProps[]): React.JSX.Element[] {
  return rows.map((row) => <AgentAppRow key={row.id} row={row} hasDivider={false} />);
}

/** A sign-in row's height and Settings' row inset, so the group keeps its shape across failed, retrying and loaded. */
const FAILED_ROW = { minHeight: 64, paddingBlock: 'var(--spacing-3)', paddingInline: 'var(--spacing-5)', boxSizing: 'border-box' } as const;
const FAILED_LINE = { flex: '1 1 auto', minWidth: 0 } as const;

/** The account's sign-ins, as a Settings section of their own: absent while the list loads and when there are none. */
function OtherAgents(): React.JSX.Element | null {
  const phase = useAgentAccessStore((state) => state.phase);
  const rows = useOtherAgentRows();
  const [isRetrying, setRetrying] = useState(false);
  useEffect(() => {
    if (phase !== 'loading') setRetrying(false);
  }, [phase]);
  const hasFailed = phase === 'failed' || (phase === 'loading' && isRetrying);
  if (!hasFailed && rows.length === 0) return null;
  const retry = (): void => {
    setRetrying(true);
    void loadAgentAccess();
  };
  return (
    <AgentApps density="settings">
      <SettingsSection label={t('account.agentAccess.otherGroup')} description={t('account.agentAccess.otherGroupDescription')} testId="agent-apps-other-agents">
        {hasFailed
          ? [(
              <HStack key="failed" gap={4} vAlign="center" justify="between" style={FAILED_ROW} data-testid="agent-apps-other-agents-failed">
                <Text type="supporting" color="secondary" style={FAILED_LINE}>{t('account.agentAccess.failed')}</Text>
                <Button label={t('onboarding.action.retry')} variant="secondary" size="sm" isLoading={isRetrying} onClick={retry} data-testid="agent-apps-other-agents-retry" />
              </HStack>
            )]
          : rowsOf(rows)}
      </SettingsSection>
    </AgentApps>
  );
}

/** Apps the local server approved that no row above accounts for, each with a Remove that takes its access away; absent when there are none. */
function ApprovedHere(): React.JSX.Element | null {
  const rows = useLocalSignInRows();
  if (rows.length === 0) return null;
  return (
    <AgentApps density="settings">
      <SettingsSection label={t('settings.agentApps.approved.title')} description={t('settings.agentApps.approved.description')} testId="agent-apps-approved">
        {rowsOf(rows)}
      </SettingsSection>
    </AgentApps>
  );
}

/** Settings' own sections, spaced as the pane spaces its sections: the apps on this computer, then the cloud connectors and the account's sign-ins while hosted MCP is on. */
export function AgentAppsSettings(): React.JSX.Element {
  const isFocused = useSettingsDialogStore((state) => state.focus === 'agent-apps');
  const isPrimed = useAgentAppsStore((state) => state.isPrimed);
  useSettingsAgentSetupSurface();
  const local = useAgentAppRows('local');
  const cloud = useAgentAppRows('cloud');
  const prompt = usePromptRowProps();
  const isServerMissing = useServerMissing();
  const failure = useLocalServerFailureNotice();
  const isCloudOn = useFlag('cloudMcp');
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!isFocused || !isPrimed) return;
    ref.current?.scrollIntoView({ block: 'start' });
    clearSettingsFocus();
  }, [isFocused, isPrimed]);
  return (
    <VStack ref={ref} gap={8} data-testid="settings-section-agent-apps">
      <AgentApps density="settings">
        <SettingsSection
          label={t('onboarding.agentApps.section.local')}
          {...(isServerMissing ? {} : { labelEnd: <AgentAppsLink link={setupGuideLink()} testId="agent-apps-list-link" /> })}
          description={isServerMissing ? failure ?? t('settings.agentApps.noServer') : t('settings.agentApps.description')}
          testId="agent-apps-list"
        >
          {[...rowsOf(local), isServerMissing ? <AgentAppRow key="diy" row={quietPromptRow(prompt)} hasDivider={false} /> : <AgentAppPromptRow key="diy" {...prompt} />]}
        </SettingsSection>
      </AgentApps>
      {cloud.length === 0 ? null : (
        <AgentApps density="settings">
          <SettingsSection label={t('onboarding.agentApps.section.cloud')} labelNote={<AgentAppsTag label={t('onboarding.agentApps.experimental')} testId="agent-apps-cloud-tag" />} testId="agent-apps-cloud">
            {rowsOf(cloud)}
          </SettingsSection>
        </AgentApps>
      )}
      <ApprovedHere />
      {isCloudOn ? <OtherAgents /> : null}
    </VStack>
  );
}
