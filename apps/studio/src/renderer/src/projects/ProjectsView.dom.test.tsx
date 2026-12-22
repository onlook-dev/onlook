import { afterEach, expect, test } from 'bun:test';
import { takeComplaints } from '../testing/dom.js';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { t } from '@studio/i18n';
import { ProjectsView } from './ProjectsView.js';

let root: Root;
let container: HTMLElement;

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  expect(takeComplaints()).toEqual([]);
});

test('on a workspace, the header menu beside New Project imports an existing project', async () => {
  let imports = 0;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<ProjectsView title="zest-maps" projects={[{ id: '/w/red-skylark', name: 'red-skylark', meta: '2d' }]} workspaces={[{ id: 'id-zest-maps', name: 'zest-maps' }]} selectedWorkspaceId="id-zest-maps" onImportExisting={() => { imports += 1; }} />);
  });
  /* The header stands above the scroller, so the first menu found is the header's own. */
  const trigger = container.querySelector<HTMLElement>('[data-testid="new-project-menu"]')!;
  await act(async () => { trigger.focus(); trigger.click(); });
  const rows = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].filter((item) => item.textContent === t('projects.menu.importExisting'));
  expect(rows).toHaveLength(1);
  await act(async () => { rows[0]!.click(); });
  expect(imports).toBe(1);
});
