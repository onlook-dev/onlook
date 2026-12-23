import { afterEach, expect, test } from 'bun:test';
import { takeComplaints } from '../testing/dom.js';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { GitStatusPill } from '@studio/git-ui';
import { PILL_FIXTURES, STUB_STRINGS } from '@studio/git-ui/fixtures';
import { GIT_PILL_GLYPHS } from './presentation.js';

let root: Root;
let container: HTMLElement;

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  expect(takeComplaints()).toEqual([]);
});

test('the hover line belongs to the body, never to the menu control beside it', async () => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<GitStatusPill state={PILL_FIXTURES['create-pr']} strings={STUB_STRINGS} glyphs={GIT_PILL_GLYPHS} tooltip={['feat/pricing']} isTooltipOpen onAction={() => {}} onPick={() => {}} />);
  });
  const line = document.querySelector('[role="tooltip"]')!;
  const chevron = container.querySelector('[data-testid="git-status-chevron"]')!;
  expect(line.textContent).toContain('feat/pricing');
  const described = [...document.querySelectorAll('[aria-describedby]')].filter((node) => node.getAttribute('aria-describedby')!.split(' ').some((id) => document.getElementById(id)?.textContent.includes('feat/pricing')));
  expect(described).toHaveLength(1);
  expect(described[0]!.contains(chevron) || chevron.contains(described[0]!)).toBe(false);
});
