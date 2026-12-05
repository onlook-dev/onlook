import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Icon } from '@astryxdesign/core/Icon';
import { VStack } from '@astryxdesign/core/VStack';
import { Text } from '@astryxdesign/core/Text';
import { CloseIcon } from '../icons/glyphs.js';
import { t } from '@studio/i18n';

const CARD = {
  position: 'relative',
  borderRadius: 'var(--radius-element)',
  border: '0.5px solid var(--color-border)',
} as const;

const DISMISS = { position: 'absolute', top: 6, right: 6 } as const;

export interface AgentSetupCardProps {
  onOpen: () => void;
  onDismiss: () => void;
}

export function AgentSetupCard({ onOpen, onDismiss }: AgentSetupCardProps): React.JSX.Element {
  return (
    <Card variant="transparent" padding={3} style={CARD} data-testid="projects-agent-setup">
      <VStack gap={2} align="stretch">
        <VStack gap={0.5} align="start">
          <Text size="base" weight="medium" style={{ paddingInlineEnd: 24 }}>
            {t('projects.agentSetup.title')}
          </Text>
          <Text size="sm" color="secondary">
            {t('projects.agentSetup.body')}
          </Text>
        </VStack>
        <Button
          label={t('projects.agentSetup.open')}
          variant="secondary"
          size="sm"
          onClick={onOpen}
          style={{ width: '100%' }}
          data-testid="projects-agent-setup-open"
        />
      </VStack>
      <Button
        label={t('projects.agentSetup.dismiss')}
        isIconOnly
        icon={<Icon icon={CloseIcon} size="sm" />}
        variant="ghost"
        size="sm"
        style={DISMISS}
        onClick={onDismiss}
        data-testid="projects-agent-setup-dismiss"
      />
    </Card>
  );
}
