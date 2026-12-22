import { afterEach, expect, it } from 'bun:test';
import { takeComplaints } from '../../testing/dom.js';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { SampleExportMenu } from './SampleExportMenu.js';

let root: Root;
let container: HTMLElement;

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  expect(takeComplaints()).toEqual([]);
});

const actions = (): string[] => [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent);

it('mounts all menu actions on first opening and retains them while the menu closes', async () => {
  const artifact = { id: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', title: 'Shop', updatedAt: 'one', pagePath: 'pages/index.html', readOnly: false };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<SampleExportMenu artifact={artifact} exporting={false} onSave={() => {}} onDelete={() => {}} onRename={() => {}} />);
  });
  expect(actions()).toEqual([]);
  const trigger = container.querySelector<HTMLButtonElement>('button')!;
  for (const isOpen of [true, false]) {
    await act(async () => { trigger.click(); });
    expect(container.querySelector('[data-testid="artifact-export-menu"]')?.getAttribute('data-menu-open')).toBe(String(isOpen));
    expect(actions()).toEqual(['Rename sample', 'Export HTML', 'Export PDF', 'Export PNG 1x', 'Export PNG 2x', 'Export JPEG', 'Delete sample']);
  }
});
