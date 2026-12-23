import { LoginAside } from '../../login/LoginAside.js';
import { ImportSourceChooserView } from '../../onboarding/ImportSourceChooser.js';
import { OnboardingSplit } from '../../onboarding/OnboardingShell.js';
import { TryItAsideView, TryItStepView } from '../../onboarding/TryItStep.js';
import { t } from '@studio/i18n';
import { noop, type Category, type Story } from './Showroom.js';

const APP = 'Claude Code';

function step(id: string, title: string, render: () => React.ReactNode): Story {
  return {
    id: `first-run-${id}`, title, wide: true,
    render: (context) => <div style={context?.isIsolated === true ? { position: 'fixed', inset: 0, zIndex: 2 } : { width: 960, height: 600 }}>{render()}</div>,
  };
}

function tryIt(doneTitle: string | undefined, name?: string): React.JSX.Element {
  return (
    <OnboardingSplit aside={<TryItAsideView scene={null} isDone={doneTitle !== undefined} name={name} />}>
      <TryItStepView doneTitle={doneTitle} onBack={noop} onDone={noop} />
    </OnboardingSplit>
  );
}

export const ONBOARDING_STEP_CATEGORIES: Category[] = [
  {
    id: 'first-run-try-it',
    title: 'First-run try it step',
    stories: [
      step('try-it-waiting', 'Waiting for the first call', () => tryIt(undefined)),
      step('try-it-done', 'An app has called', () => tryIt(t('onboarding.tryIt.done', { app: APP }), APP)),
      step('try-it-done-any-agent', 'An agent Onlook can’t name has called', () => tryIt(t('onboarding.tryIt.doneAnyAgent'))),
    ],
  },
  {
    id: 'first-run-import-busy',
    title: 'First-run import, making a blank Project',
    stories: [
      step('import-creating', 'Starting from scratch', () => <ImportSourceChooserView isCreatingBlank aside={<LoginAside />} onPickFolder={noop} onBack={noop} onCreateBlank={noop} onOpen={noop} />),
    ],
  },
];
