import { Toast } from '@astryxdesign/core/Toast';
import { ToolCalls } from '@studio/chat-ui';
import type { GithubProjectCode } from '@studio/events';
import { t } from '@studio/i18n';
import { githubProjectToast } from '../../topbar/useGithubProject.js';
import { chatStrings } from '../../chat/chatStrings.js';
import { ForwardIcon } from '../../icons/glyphs.js';
import { Focused, noop, type Gallery } from './Showroom.js';

const outcomes = {
  created: true,
  pushed: true,
  pulled: true,
  fetched: true,
  no_changes: true,
  push_refused: true,
  pull_refused: true,
  sso_required: true,
  approval_required: true,
  disconnected: true,
  revoked: true,
  expired: true,
  missing_scopes: true,
  not_configured: true,
  provider_unavailable: true,
  rate_limited: true,
  token_lifetime: true,
  git_unavailable: true,
  not_found: true,
  invalid_request: true,
  not_offered: true,
  read_only: true,
  forbidden: true,
  dirty: true,
  busy: true,
  cancelled: true,
  changed: true,
} satisfies Record<GithubProjectCode, true>;

export const GITHUB_PROJECT_GALLERY: Gallery = {
  id: 'github-project',
  title: 'GitHub project outcomes',
  categories: [...(Object.keys(outcomes) as GithubProjectCode[]).map((code) => ({
    id: code.replaceAll('_', '-'),
    title: code,
    stories: (['default', 'hover', 'focus'] as const).map((state) => ({
      id: `github-project-${code}-${state}`,
      title: state,
      render: () => {
        const toast = githubProjectToast({ code, message: t(`github.project.${code}`) });
        return <Focused selector={state === 'default' ? undefined : 'button'} hover={state === 'hover'}>
          <div style={{ width: 'min(460px, 100%)' }}>
            <Toast {...toast} isAutoHide={false} autoHideDuration={5000} onDismiss={noop} />
          </div>
        </Focused>;
      },
    })),
  })), {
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
