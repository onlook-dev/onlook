import { describe, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { AgentPill } from './AgentPill.js';
import { STATUS_DOT_PULSE } from './StatusDot.js';

function dot(isWorking: boolean): string {
  const markup = renderToStaticMarkup(<AgentPill band={{ agent: 'claude-code', isWorking }} gap={0} />);
  const at = markup.indexOf('data-testid="topbar-agent-dot"');
  expect(at).toBeGreaterThan(-1);
  return markup.slice(markup.lastIndexOf('<span', at), markup.indexOf('>', at) + 1);
}

describe('the outside agent pill in the band (ONL-3473)', () => {
  it('draws its dot in the live-presence teal, pulsing while the agent works', () => {
    const working = dot(true);
    expect(working).toContain('background:var(--color-icon-teal)');
    expect(working).toContain(STATUS_DOT_PULSE);
  });

  it('keeps the dot teal and still while the agent is connected but quiet', () => {
    const quiet = dot(false);
    expect(quiet).toContain('background:var(--color-icon-teal)');
    expect(quiet).not.toContain(STATUS_DOT_PULSE);
  });
});
