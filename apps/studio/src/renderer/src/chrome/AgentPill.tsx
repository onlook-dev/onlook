import { Stack } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import { outsideAgentDisplayName, type OutsideAgentBand } from '@studio/events';
import { t } from '@studio/i18n';
import { EasedWidth, Presence } from './Presence.js';
import { StatusDot } from './StatusDot.js';
import './chrome.css';

/** The git-status pill's height, as `UpdatePill` states it. */
const PILL_HEIGHT = 26;

function nameOf(band: OutsideAgentBand): string {
  return (band.agent === null ? null : outsideAgentDisplayName(band.agent)) ?? t('topbar.agent.yourAgent');
}

function AgentPillView({ band, onShow }: { band: OutsideAgentBand; onShow: () => void }): React.JSX.Element {
  const name = nameOf(band);
  return (
    <Stack
      as="button"
      data-testid="topbar-agent"
      data-agent-working={band.isWorking ? 'true' : 'false'}
      aria-label={band.isWorking ? t('topbar.agent.working', { name }) : t('topbar.agent.quiet', { name })}
      onClick={onShow}
      className="region-no-drag update-pill"
      direction="horizontal"
      align="center"
      gap={1.5}
      paddingInline={2}
      style={{
        height: PILL_HEIGHT,
        background: 'var(--studio-update-fill)',
        borderRadius: 'var(--radius-element)',
        border: 'none',
        font: 'inherit',
        flex: '0 0 auto',
        cursor: 'pointer',
      }}
    >
      <StatusDot status={band.isWorking ? 'working' : 'done'} isLive gap={0} label="" testId="topbar-agent-dot" />
      <EasedWidth>
        <Text type="body" style={{ color: 'var(--studio-update-ink)' }}>
          {name}
        </Text>
      </EasedWidth>
    </Stack>
  );
}

export function AgentPill({ band, gap }: { band: OutsideAgentBand | undefined; gap: number }): React.JSX.Element {
  return (
    <Presence isShown={band !== undefined} gap={gap}>
      {band === undefined ? null : <AgentPillView band={band} onShow={() => window.studioChrome.showOutsideAgent()} />}
    </Presence>
  );
}
