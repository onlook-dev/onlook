import { afterEach, expect, test } from 'bun:test';
import { takeComplaints } from '../testing/dom.js';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { UsageMeter } from '@studio/chat-ui';

let root: Root;
let container: HTMLElement;

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  expect(takeComplaints()).toEqual([]);
});

const LIMITS = [{ id: 'session', label: 'Session quota', percentLabel: '32%', resetLabel: '', percent: 32 }];

test.each([
  ['a signed-in account', { account: 'first' }, true],
  ['usage with no account to scope it', {}, true],
  ['nobody signed in', { account: null }, false],
] as const)('the opened meter shows the limits it was given: %s', async (_name, scope, isShown) => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<UsageMeter percent={40} label="Usage" tooltipTitle="Context window" tooltipDetail="40% used" limitsTitle="Plan usage limits" limits={LIMITS} {...scope} />);
  });
  const meter = container.querySelector<HTMLElement>('[data-testid="chat-usage-meter"]')!;
  await act(async () => { meter.focus(); meter.click(); });
  const panel = document.querySelector('[role="dialog"]')?.textContent ?? '';
  expect(panel).toContain('Context window');
  expect(panel.includes('Session quota')).toBe(isShown);
});
