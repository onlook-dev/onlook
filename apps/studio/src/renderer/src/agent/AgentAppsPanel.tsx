import type { ReactNode } from 'react';
import { t } from '@studio/i18n';
import { AgentAppGroup, AgentAppPromptRow, AgentAppRow, AgentAppRows, AgentApps, type AgentAppsDensity } from '@studio/onboarding-ui';
import { quietPromptRow, useAgentAppRows, usePromptRowProps, useServerMissing } from './agentAppRows.js';

/**
 * Every supported app, then the prompt for any other agent, in one list; `children` adds groups below.
 * With no server the list says so once, above it, and the prompt row goes quiet with the rest.
 */
export function AgentAppsPanel({ density, children }: { density: AgentAppsDensity; children?: ReactNode }): React.JSX.Element {
  const rows = useAgentAppRows();
  const prompt = usePromptRowProps();
  const isServerMissing = useServerMissing();
  return (
    <AgentApps density={density}>
      <AgentAppGroup testId="agent-apps-list" {...(isServerMissing ? { label: t('onboarding.agentApps.noServerNote') } : {})}>
        <AgentAppRows rows={rows} />
        {isServerMissing ? (
          <AgentAppRow row={quietPromptRow(prompt)} hasDivider={rows.length > 0} />
        ) : (
          <AgentAppPromptRow {...prompt} hasDivider={rows.length > 0} />
        )}
      </AgentAppGroup>
      {children}
    </AgentApps>
  );
}
