import { useEffect, useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Grid } from '@astryxdesign/core/Grid';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import type { StartHold } from '@studio/events';
import { t } from '@studio/i18n';
import { NoticeCard } from '@studio/chat-ui';
import { otherAgentsPrompt, usePromptRow } from '../agent/agentAppRows.js';
import { listAgentApps, primeAgentApps, useAgentAppsStore } from '../agent/agentApps.js';
import { openSettings } from '../settings/settingsDialogStore.js';

export interface AgentChoiceNoticeProps {
  startHold: StartHold;
  isCopied: boolean;
  isCopyPending: boolean;
  onSetUpChat: () => void;
  onConnectApp: () => void;
  onCopyPrompt: () => void;
}

interface Row {
  id: 'chat' | 'app';
  name: React.ReactNode;
  line: string;
  button: string;
  buttonName: string;
  isDisabled?: boolean;
  onPress: () => void;
}

function Connected({ name }: { name: string }): React.JSX.Element {
  return (
    <HStack gap={1.5} vAlign="center" style={{ display: 'inline-flex', width: 'auto' }}>
      <span style={{ whiteSpace: 'nowrap' }}>{name}</span>
      <span role="img" aria-label={t('onboarding.tile.connected')} data-testid="chat-agent-choice-connected" style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--color-icon-teal)' }} />
    </HStack>
  );
}

/** The two ways to work with an agent while this Project's start is held: chat here on a plan, or an agent app on this computer (ONL-3732). */
export function AgentChoiceNotice({ startHold, isCopied, isCopyPending, onSetUpChat, onConnectApp, onCopyPrompt }: AgentChoiceNoticeProps): React.JSX.Element {
  const title = t('chat.agentChoice.title');
  const setUp = t('settings.setUp');
  const chat: Row = { id: 'chat', name: t('chat.agentChoice.chat.name'), line: t('chat.agentChoice.chat.line'), button: setUp, buttonName: setUp, onPress: onSetUpChat };
  const connect = t('onboarding.agentApps.connect');
  const app: Row = startHold.hasLocalAgentApp
    ? {
        id: 'app',
        name: <Connected name={t('chat.agentChoice.app.name')} />,
        line: t('chat.agentChoice.app.connectedLine'),
        button: isCopied ? t('onboarding.agentApps.copied') : t('onboarding.setup.action.copy'),
        buttonName: t('onboarding.agentApps.copyPrompt'),
        isDisabled: isCopyPending,
        onPress: onCopyPrompt,
      }
    : { id: 'app', name: t('chat.agentChoice.app.name'), line: t('chat.agentChoice.app.line'), button: connect, buttonName: connect, onPress: onConnectApp };
  const rows = startHold.hasLocalAgentApp ? [app, chat] : [chat, app];
  // One grid for both rows: the button column takes the widest button, so the buttons and the text line up.
  return (
    <NoticeCard label={title} title={title} testId="chat-agent-choice" cause="start-hold">
      <Grid width="100%" columnGap={3} rowGap={3} align="center" style={{ gridTemplateColumns: 'minmax(0, 1fr) auto' }}>
        {rows.flatMap((row) => [
          <VStack key={`${row.id}-text`} gap={0} data-testid={`chat-agent-choice-${row.id}`}>
            <Text type="supporting" color="primary">{row.name}</Text>
            <Text type="supporting" color="secondary">{row.line}</Text>
          </VStack>,
          <Button key={`${row.id}-button`} label={row.button} aria-label={row.buttonName} variant="secondary" size="sm" width="100%" isDisabled={row.isDisabled ?? false} onClick={row.onPress} data-testid={`chat-agent-choice-${row.id}-action`} />,
        ])}
      </Grid>
    </NoticeCard>
  );
}

/** The card wired to what already exists: the harness's setup in Settings, Settings › Agent apps, and the Manual setup prompt. */
export function HeldAgentChoice({ startHold }: { startHold: StartHold }): React.JSX.Element {
  const localUrl = useAgentAppsStore((state) => state.localUrl);
  const connectionFile = useAgentAppsStore((state) => state.connectionFile);
  const prompt = localUrl === undefined ? '' : otherAgentsPrompt({ localUrl, connectionFile });
  const row = usePromptRow((text) => navigator.clipboard.writeText(text), prompt);
  const [isListing, setListing] = useState(false);
  useEffect(() => {
    if (startHold.hasLocalAgentApp) primeAgentApps();
  }, [startHold.hasLocalAgentApp]);
  const copyPrompt = async (): Promise<void> => {
    if (prompt !== '') return row.copy();
    setListing(true);
    await listAgentApps();
    setListing(false);
    const latest = useAgentAppsStore.getState();
    if (latest.localUrl !== undefined) await row.copy(otherAgentsPrompt({ localUrl: latest.localUrl, connectionFile: latest.connectionFile }));
  };
  return (
    <AgentChoiceNotice
      startHold={startHold}
      isCopied={row.isCopied}
      isCopyPending={isListing}
      onSetUpChat={() => openSettings('chat-agent-choice', undefined, startHold.harness)}
      onConnectApp={() => openSettings('chat-agent-choice', 'agent-apps')}
      onCopyPrompt={() => void copyPrompt()}
    />
  );
}
