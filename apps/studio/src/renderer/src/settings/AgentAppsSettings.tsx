import { useEffect, useRef } from 'react';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { t } from '@studio/i18n';
import { AgentAppsPanel } from '../agent/AgentAppsPanel.js';
import { useAgentSetupSurface } from '../agent/agentAppRows.js';
import { useAgentAppsStore } from '../agent/agentApps.js';
import { clearSettingsFocus, useSettingsDialogStore } from './settingsDialogStore.js';

export function useSettingsAgentSetupSurface(): void {
  const fromCard = useSettingsDialogStore((state) => state.source === 'agent-setup-card');
  useAgentSetupSurface(fromCard ? 'projects' : 'settings');
}

/** Drawn as groups of its own, not inside a section's card, which would put a box inside a box. */
export function AgentAppsSettings(): React.JSX.Element {
  const isFocused = useSettingsDialogStore((state) => state.focus === 'agent-apps');
  const isPrimed = useAgentAppsStore((state) => state.isPrimed);
  useSettingsAgentSetupSurface();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!isFocused || !isPrimed) return;
    ref.current?.scrollIntoView({ block: 'start' });
    clearSettingsFocus();
  }, [isFocused, isPrimed]);
  return (
    <VStack ref={ref} gap={2} data-testid="settings-section-agent-apps">
      <VStack gap={0.5}>
        <Text type="body" size="lg" color="secondary">{t('settings.agentApps.title')}</Text>
        <Text type="supporting">{t('settings.agentApps.description')}</Text>
      </VStack>
      <AgentAppsPanel density="settings" />
    </VStack>
  );
}
