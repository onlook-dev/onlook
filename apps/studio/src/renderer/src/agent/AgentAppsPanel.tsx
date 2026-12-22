import type { ReactNode } from 'react';
import { Text } from '@astryxdesign/core/Text';
import { t } from '@studio/i18n';
import { AgentAppGroup, AgentAppPromptRow, AgentAppRow, AgentAppRows, AgentApps, type AgentAppsDensity } from '@studio/onboarding-ui';
import { quietPromptRow, setupGuideLink, useAgentAppRows, useLocalServerFailureNotice, usePromptRowProps, useServerMissing } from './agentAppRows.js';

/**
 * The apps on this computer, closed by the prompt for any other agent, then the cloud connectors; `children` adds groups below.
 * With no server the list says so once, above it, and the prompt row goes quiet with the rest.
 */
export function AgentAppsPanel({ density, children }: { density: AgentAppsDensity; children?: ReactNode }): React.JSX.Element {
  const local = useAgentAppRows('local');
  const cloud = useAgentAppRows('cloud');
  const prompt = usePromptRowProps();
  const isServerMissing = useServerMissing();
  const failure = useLocalServerFailureNotice();
  return (
    <AgentApps density={density}>
      {isServerMissing ? <Text type="supporting" color="secondary" data-testid="agent-apps-no-server">{failure ?? t('onboarding.agentApps.noServerNote')}</Text> : null}
      <AgentAppGroup testId="agent-apps-list" label={t('onboarding.agentApps.section.local')} {...(isServerMissing ? {} : { link: setupGuideLink() })}>
        <AgentAppRows rows={local} />
        {isServerMissing ? (
          <AgentAppRow row={quietPromptRow(prompt)} hasDivider={local.length > 0} />
        ) : (
          <AgentAppPromptRow {...prompt} hasDivider={local.length > 0} />
        )}
      </AgentAppGroup>
      {cloud.length === 0 ? null : (
        <AgentAppGroup testId="agent-apps-cloud" label={t('onboarding.agentApps.section.cloud')} tag={t('onboarding.agentApps.experimental')}>
          <AgentAppRows rows={cloud} />
        </AgentAppGroup>
      )}
      {children}
    </AgentApps>
  );
}
