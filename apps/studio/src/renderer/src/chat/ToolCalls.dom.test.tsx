import { afterEach, expect, test } from 'bun:test';
import { takeComplaints } from '../testing/dom.js';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ToolCalls } from '@studio/chat-ui';
import type { ToolCallView } from '@studio/events';
import { chatStrings } from './chatStrings.js';
import { ForwardIcon } from '../icons/glyphs.js';

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  expect(takeComplaints()).toEqual([]);
});

test.each([1, 3])('expanded activity reports exactly %i failed commands', async (failed) => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const calls = Array.from({ length: 3 }, (_, index): ToolCallView => {
    const status = index < failed ? 'failed' : 'completed';
    return { toolCallId: `command-${index}`, kind: 'other', name: 'Bash', title: 'Bash', status, displayStatus: status, startedAt: 0, input: { command: `echo ${index}` } };
  });
  await act(async () => root!.render(<ToolCalls calls={calls} turnSucceeded={failed === 1} strings={chatStrings('ChatGPT', 'codex', false)} chevronIcon={ForwardIcon} onRespond={() => undefined} />));
  const summary = container.querySelector<HTMLButtonElement>('[data-testid="tool-activity"] > button')!;
  expect(summary.textContent).toBe(failed === 1 ? 'Ran 3 steps' : 'Ran 3 steps, 3 failed');
  await act(async () => summary.click());

  const group = container.querySelector('[data-testid="tool-grouped-commands"] > button');
  expect(group?.textContent).toBe(`Ran 3 commands, ${failed} failed`);
  expect(group?.getAttribute('data-status')).toBe('error');
});

test('activity transitions preserve disclosure across running, failure, cancellation and completion, but not a new owner', async () => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const calls = (owner: string, status: ToolCallView['displayStatus']): ToolCallView[] => [{
    toolCallId: owner, kind: 'other', name: 'mcp__studio__create_frame', title: 'Create frame', status: status === 'failed' ? 'failed' : status === 'canceled' ? 'canceled' : status === 'completed' ? 'completed' : 'in_progress', displayStatus: status, startedAt: 0, input: { name: 'Home', url: 'http://localhost:3000' },
  }];
  const draw = async (owner: string, status: ToolCallView['displayStatus']): Promise<void> => {
    await act(async () => root!.render(<ToolCalls calls={calls(owner, status)} strings={chatStrings('ChatGPT', 'codex', false)} chevronIcon={ForwardIcon} onRespond={() => undefined} />));
  };
  const button = (): HTMLButtonElement => container!.querySelector('[data-testid="tool-activity"] button')!;
  await draw('first', 'in_progress');
  expect(button().getAttribute('aria-expanded')).toBe('false');
  await act(async () => button().click());
  expect(button().getAttribute('aria-expanded')).toBe('true');
  await draw('first', 'failed');
  expect(button().getAttribute('data-status')).toBe('error');
  expect(button().textContent).toContain('failed');
  expect(button().getAttribute('aria-expanded')).toBe('true');
  await act(async () => button().click());
  expect(button().getAttribute('aria-expanded')).toBe('false');
  expect(button().getAttribute('data-status')).toBe('error');
  expect(button().textContent).toContain('failed');
  await act(async () => button().click());
  await draw('first', 'canceled');
  expect(button().getAttribute('aria-expanded')).toBe('true');
  expect(button().getAttribute('data-status')).toBe('completed');
  expect(button().textContent).not.toContain('failed');
  await draw('first', 'completed');
  expect(button().getAttribute('aria-expanded')).toBe('true');
  await draw('second', 'in_progress');
  expect(button().getAttribute('aria-expanded')).toBe('false');
});
