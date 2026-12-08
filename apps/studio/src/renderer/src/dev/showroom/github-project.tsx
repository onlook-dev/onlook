import { ToolCalls } from '@studio/chat-ui';
import { t } from '@studio/i18n';
import { chatStrings } from '../../chat/chatStrings.js';
import { ForwardIcon } from '../../icons/glyphs.js';
import { noop, type Gallery } from './Showroom.js';

export const GITHUB_PROJECT_GALLERY: Gallery = {
  id: 'github-project',
  title: 'GitHub project outcomes',
  categories: [{
    id: 'agent',
    title: 'GitHub in Project Chat',
    stories: (['in_progress', 'completed', 'failed', 'denied', 'canceled'] as const).map((status) => ({
      id: `github-project-agent-${status.replaceAll('_', '-')}`,
      title: status,
      render: () => <ToolCalls
        calls={[{ toolCallId: `github-${status}`, name: 'github_project', kind: 'other', title: t('github.name'), status, displayStatus: status, startedAt: 0, input: { operation: 'push' } }]}
        strings={chatStrings(t('github.name'), 'codex', false)} chevronIcon={ForwardIcon} onRespond={noop}
      />,
    })),
  }],
};
