import { useLayoutEffect, useRef } from 'react';
import { ProjectsSidebar } from '../../projects/ProjectsSidebar.js';
import { noop, type Gallery } from './Showroom.js';

const STATES = ['default', 'long-list', 'scrolled', 'open-hover', 'open-focus', 'dismiss-hover'] as const;
type State = (typeof STATES)[number];

const WORKSPACES = Array.from({ length: 40 }, (_, index) => ({
  id: `folder-${String(index)}`,
  name: `folder-${String(index)}`,
}));

const BUTTON_STATES = `
[data-agent-setup-still="open-hover"] [data-testid="projects-agent-setup-open"],
[data-agent-setup-still="dismiss-hover"] [data-testid="projects-agent-setup-dismiss"] {
  background-image: linear-gradient(var(--color-overlay-hover), var(--color-overlay-hover));
}
[data-agent-setup-still="open-focus"] [data-testid="projects-agent-setup-open"] {
  outline: 2px solid var(--color-accent);
  outline-offset: var(--button-focus-offset);
}`;

function Still({ state }: { state: State }): React.JSX.Element {
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (state !== 'scrolled') return;
    const scroller = Array.from(root.current?.querySelectorAll<HTMLElement>('*') ?? []).find((element) =>
      getComputedStyle(element).overflowY === 'auto' && element.scrollHeight > element.clientHeight,
    );
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  }, [state]);
  return (
    <div ref={root} data-agent-setup-still={state} style={{ width: 300, height: 560, background: 'var(--studio-ground)' }}>
      <style href="agent-setup-button-states" precedence="medium">{BUTTON_STATES}</style>
      <ProjectsSidebar
        workspaces={state === 'long-list' || state === 'scrolled' ? WORKSPACES : WORKSPACES.slice(0, 3)}
        isRecentSelected
        version="0.4.0-beta.812"
        isAgentSetupVisible
        onAgentSetupOpen={noop}
        onAgentSetupDismiss={noop}
      />
    </div>
  );
}

export const AGENT_SETUP_GALLERY: Gallery = {
  id: 'agent-setup',
  title: 'Projects agent setup card',
  subtitle: 'The actual rail with the card that leads existing users into agent setup (ONL-3480).',
  frame: (children) => <div style={{ paddingBottom: 560 }}>{children}</div>,
  categories: [{
    id: 'states',
    title: 'Rail footer states',
    stories: STATES.map((state) => ({
      id: `agent-setup-${state}`,
      title: state,
      render: () => <Still state={state} />,
    })),
  }],
};
