import '../testing/dom.js';
import { describe, expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IDLE_UPDATE_STATE, type AppCommand, type UpdateState } from '@studio/events';
import { AppMenuView } from './AppMenu.js';
import { appMenuSections } from './appMenuSections.js';

const OFFERED: readonly AppCommand[] = ['settings', 'check-for-updates', 'quit'];

async function openOnUpdateRow(update: UpdateState | undefined): Promise<{ label: string | undefined; run: AppCommand[]; aria: string | null }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const run: AppCommand[] = [];
  try {
    await act(async () => root.render(
      <AppMenuView
        sections={appMenuSections(OFFERED, [], true, update)}
        onCommand={(command) => run.push(command)}
        onHelp={() => undefined}
      />,
    ));
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="app-menu-button"]')!.click());
    const row = document.querySelector<HTMLElement>('[data-testid="app-menu-item"][data-value="check-for-updates"]');
    await act(async () => row?.click());
    return { label: row?.textContent ?? undefined, run, aria: row?.getAttribute('aria-disabled') ?? null };
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}

// Windows draws this menu in place of the OS menu, so it is the only Check for Updates a Windows user has (ONL-3185).
describe('the app menu Windows draws', () => {
  it('says updates are unavailable, and runs nothing, on a build that cannot update', async () => {
    const opened = await openOnUpdateRow({ status: 'unsupported', message: 'Source builds do not update themselves.' });
    expect(opened.label).toContain('Updates Unavailable');
    expect(opened.aria).toBe('true');
    expect(opened.run).toEqual([]);
  });

  it('offers the check, and runs it, on a build that can update', async () => {
    const opened = await openOnUpdateRow(IDLE_UPDATE_STATE);
    expect(opened.label).toContain('Check for Updates');
    expect(opened.aria).toBeNull();
    expect(opened.run).toEqual(['check-for-updates']);
  });

  it('offers no press before main has answered', async () => {
    const opened = await openOnUpdateRow(undefined);
    expect(opened.label).toContain('Check for Updates');
    expect(opened.aria).toBe('true');
    expect(opened.run).toEqual([]);
  });

  it('names the download and its percent while one runs, and takes no check that would hide it', async () => {
    const opened = await openOnUpdateRow({ status: 'downloading', percent: 42, version: '0.4.2' });
    expect(opened.label).toContain('42%');
    expect(opened.run).toEqual([]);
  });
});
