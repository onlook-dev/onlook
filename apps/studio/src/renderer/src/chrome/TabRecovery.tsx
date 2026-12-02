import { Button } from '@astryxdesign/core/Button';
import { Heading } from '@astryxdesign/core/Heading';
import { VStack } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import { t } from '@studio/i18n';

export function TabRecovery({ phase, onReload }: {
  phase: 'retrying' | 'failed';
  onReload: () => void;
}): React.JSX.Element {
  return (
    <VStack width="100%" height="100%" align="center" justify="center" padding={8}
      data-testid="tab-recovery" data-phase={phase}
      style={{ boxSizing: 'border-box', background: 'var(--studio-ground)', overflow: 'auto' }}>
      <VStack width="100%" align="start" gap={6} style={{ maxWidth: 400 }}>
        <VStack align="start" gap={3} role="status" aria-live="polite">
          <Heading level={2} style={{ textWrap: 'balance' }}>
            {phase === 'failed' ? t('tabs.recovery.failed') : t('tabs.recovery.retrying')}
          </Heading>
          <Text color="secondary" style={{ lineHeight: 1.6, textWrap: 'pretty' }}>
            {phase === 'failed' ? t('tabs.recovery.detail') : t('tabs.recovery.otherTabs')}
          </Text>
        </VStack>
        {phase === 'failed' && <Button label={t('tabs.reload')} variant="primary" size="md" onClick={onReload} data-testid="tab-recovery-reload" />}
      </VStack>
    </VStack>
  );
}
