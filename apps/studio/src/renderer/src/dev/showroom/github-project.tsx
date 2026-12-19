import { ToolCalls } from '@studio/chat-ui';
import { useState } from 'react';
import { GIT_PILL_SHIPPED_DEFAULTS, type ChromeSlots } from '@studio/events';
import { GitStatusPill } from '@studio/git-ui';
import { pillStateOf } from '@studio/git-ui/derive';
import { measurement, row } from '@studio/git-ui/measurement-fixtures';
import { t } from '@studio/i18n';
import { chatStrings } from '../../chat/chatStrings.js';
import { publishingButton } from '../../chrome/TopBar.js';
import { GIT_PILL_GLYPHS, GIT_STATUS_STRINGS, leadingFor } from '../../git-status/presentation.js';
import { publishingContext } from '../../git-status/publishing.js';
import { ForwardIcon } from '../../icons/glyphs.js';
import { noop, type Gallery } from './Showroom.js';

const STEPS = ['ready', 'pushing', 'creating', 'open', 'attention', 'nothing'] as const;
type Step = typeof STEPS[number];

function PublishingStory({ initial }: { initial: Step }): React.JSX.Element {
  const [step, setStep] = useState(initial);
  const snapshot = row(measurement({ connectionMeasured: true, ahead: step === 'nothing' ? 0 : 1,
    ...(step === 'open' ? { pr: { number: 42, url: 'https://github.com/example/design/pull/42', state: 'OPEN', isDraft: false,
      mergeStateStatus: 'CLEAN', baseRefName: 'main', checks: 'passing', updatedAt: '2026-01-01T00:00:00Z' } } : {}),
  }));
  const action = step === 'pushing' ? 'push' : step === 'creating' ? 'create-pr' : undefined;
  const git: NonNullable<ChromeSlots['git']> = { row: snapshot, defaults: GIT_PILL_SHIPPED_DEFAULTS, publishing: true,
    isWorking: action !== undefined, canSubmit: true, ...(action === undefined ? {} : { workingAction: action }),
    ...(step === 'attention' ? { publishingRefusal: { context: publishingContext(snapshot), action: 'create-pr', message: t('github.project.sso_required') } } : {}),
  };
  const state = pillStateOf(snapshot, git.defaults, git.isWorking, action);
  return <div style={{ display: 'grid', justifyItems: 'end', gap: 12 }}>
    <GitStatusPill state={state} strings={GIT_STATUS_STRINGS} glyphs={{ ...GIT_PILL_GLYPHS, leading: leadingFor('create-pr') }}
      publishing={publishingButton(git, state)} onAction={() => setStep('pushing')} onOpenPr={noop} />
    <div><select aria-label="Publishing state" value={step} onChange={(event) => setStep(STEPS.find((item) => item === event.target.value) ?? 'ready')}>
      {STEPS.map((item) => <option key={item}>{item}</option>)}
    </select></div>
  </div>;
}

export const GITHUB_PROJECT_GALLERY: Gallery = {
  id: 'github-project',
  title: 'GitHub project outcomes',
  categories: [{
    id: 'publishing', title: 'Git button transitions',
    stories: STEPS.map((step) => ({ id: `publishing-${step}`, title: step, render: () => <PublishingStory initial={step} /> })),
  }, {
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
