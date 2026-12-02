import { describe, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { TabRecovery } from './TabRecovery.js';

describe('tab recovery', () => {
  it('offers Reload after recovery fails and explains that other tabs remain available', () => {
    const markup = renderToStaticMarkup(<TabRecovery phase="failed" onReload={() => undefined} />);
    expect(markup).toContain('This tab isn’t responding');
    expect(markup).toContain('Your other tabs are still available.');
    expect(markup).toContain('tab-recovery-reload');
    expect(markup).toContain('Reload tab');
    expect(markup).toContain('role="status"');
  });

  it('shows automatic recovery without offering a second concurrent reload', () => {
    const markup = renderToStaticMarkup(<TabRecovery phase="retrying" onReload={() => undefined} />);
    expect(markup).toContain('Reopening this tab…');
    expect(markup).not.toContain('<button');
  });
});
