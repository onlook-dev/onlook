import '../../testing/dom.js';
import { expect, test } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { t } from '@studio/i18n';
import { takeComplaints } from '../../testing/dom.js';
import { PROJECT_SETUP_GALLERY } from './project-setup.js';

test('manual conflict and cleared Showroom states use the saved URL, and saving clears the note', async () => {
  const stories = PROJECT_SETUP_GALLERY.categories.flatMap((category) => category.stories);
  const conflict = stories.find((story) => story.id === 'project-setup-preview-conflict')!;
  const cleared = stories.find((story) => story.id === 'project-setup-preview-conflict-cleared')!;
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const url = 'https://studio.localhost/designs?theme=dark';
  const note = t('projectSetup.preview.runningConflict', { url });
  try {
    await act(async () => { root.render(conflict.render()); });
    expect(container.textContent).toContain(note);
    expect(container.textContent).not.toContain('another-project');
    await act(async () => { container.querySelector<HTMLButtonElement>('.setup-preview button[aria-expanded]')!.click(); });
    expect(container.querySelector('input')?.value).toBe(url);
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="project-setup-preview-save-web"]')!.click(); });
    expect(container.textContent).not.toContain(note);
    expect(container.querySelector('[data-phase="resting"] [data-preview-source]')?.textContent).toContain(url);
    await act(async () => { root.render(<div key="cleared">{cleared.render()}</div>); });
    expect(container.textContent).not.toContain(note);
    expect(container.querySelector('[data-preview-source="manual"]')?.textContent).toContain(url);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
  expect(takeComplaints()).toEqual([]);
});
