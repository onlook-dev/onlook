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

test.each([
  ['share_canvas_item', 'allow_once', 'reject_once'],
  ['mcp__studio__share_canvas_item', 'allow', 'deny'],
])('a %s request names the Sample and responds with the original option IDs', async (name, allow, deny) => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const call: ToolCallView = {
    toolCallId: 'share', name, kind: 'other', title: name, status: 'in_progress', displayStatus: 'awaiting_approval',
    startedAt: 0, input: { nodeId: 'internal-node-id' }, permission: {
      requestId: 'request', description: 'Morning Sketch', options: [
        { kind: 'allow_once', optionId: allow, label: 'Approve' },
        { kind: 'reject_once', optionId: deny, label: 'Deny' },
      ],
    },
  };
  const responses: string[][] = [];
  const draw = (entry: ToolCallView) => act(async () => root!.render(<ToolCalls calls={[entry]}
    strings={chatStrings('ChatGPT', 'codex', false)} chevronIcon={ForwardIcon}
    onRespond={(id, option) => { responses.push([id, option]); }} />));

  await draw(call);
  const card = container.querySelector('[data-testid="permission-request"]')!;
  expect(card.textContent).toBe('Share Morning Sketch to a link?Anyone with the link can view it.Don’t shareShare');
  expect(container.textContent).not.toContain('internal-node-id');
  expect(container.textContent).not.toContain(name);
  for (const button of card.querySelectorAll('button')) await act(async () => button.click());
  expect(responses).toEqual([['request', deny], ['request', allow]]);

  await draw({ ...call, permission: undefined, displayStatus: 'failed', status: 'failed', shareRequestOutcome: 'deny' });
  expect(container.textContent).toBe('Not shared');
  await draw({ ...call, permission: undefined, displayStatus: 'canceled', status: 'canceled', shareRequestOutcome: 'canceled' });
  expect(container.textContent).toBe('Share request withdrawn');
});

test.each([1, 3])('expanded activity reports exactly %i failed commands', async (failed) => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const calls = Array.from({ length: 3 }, (_, index): ToolCallView => {
    const status = index < failed ? 'failed' : 'completed';
    return { toolCallId: `command-${index}`, kind: 'other', name: 'Bash', title: 'Bash', status, displayStatus: status, startedAt: 0, input: { command: `echo ${index}` } };
  });
  await act(async () => root!.render(<ToolCalls calls={calls} turnPhase={failed === 1 ? 'succeeded' : 'failed'} strings={chatStrings('ChatGPT', 'codex', false)} chevronIcon={ForwardIcon} onRespond={() => undefined} />));
  const summary = container.querySelector<HTMLButtonElement>('[data-testid="tool-activity"] > button')!;
  expect(summary.textContent).toBe(failed === 1 ? 'Ran 3 steps' : 'Ran 3 steps, 3 failed');
  expect(summary.getAttribute('data-status')).toBe(failed === 1 ? 'completed' : 'error');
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

test('a denied file deletion appears once without error styling, but a failed delete still says failed', async () => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const draw = async (status: 'denied' | 'failed', result?: string, nextStep = false): Promise<void> => {
    const call: ToolCallView = {
      toolCallId: status, kind: 'other', name: 'delete_project_file', title: 'Delete file', status,
      displayStatus: status, startedAt: 0, input: { path: 'draft.css' }, ...(result === undefined ? {} : { result }),
    };
    const calls = nextStep ? [call, { ...call, toolCallId: 'next', name: 'read_artifact', status: 'completed' as const, displayStatus: 'completed' as const, input: {} }] : [call];
    await act(async () => root!.render(<ToolCalls calls={calls} strings={chatStrings('ChatGPT', 'codex', false)} chevronIcon={ForwardIcon} onRespond={() => undefined} resolveImage={async () => null} />));
  };
  const sentences = (): string[] => [...container!.querySelectorAll('[data-row-sentence]')].map((element) => element.textContent ?? '');

  await draw('denied');
  expect(sentences()).toEqual(['Didn’t delete draft.css']);
  expect(container.querySelector('[data-status="error"], [aria-expanded]')).toBeNull();

  await draw('denied', 'The deletion was declined.');
  const details = container.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
  await act(async () => details.click());
  expect(details.getAttribute('aria-expanded')).toBe('true');
  expect(sentences()).toEqual(['Didn’t delete draft.css']);
  expect(container.textContent).toContain('The deletion was declined.');
  expect(container.querySelector('[data-status="error"]')).toBeNull();

  await draw('denied', 'The deletion was declined.', true);
  expect(details.getAttribute('aria-expanded')).toBe('true');
  expect(sentences().filter((sentence) => sentence.includes('Didn’t delete draft.css'))).toEqual(['Didn’t delete draft.css']);
  expect(container.textContent).toContain('The deletion was declined.');
  expect(container.querySelector('[data-status="error"]')).toBeNull();

  await draw('failed', 'The file is read-only.');
  const failed = container.querySelector<HTMLButtonElement>('[data-testid="tool-activity"] button')!;
  expect(failed.getAttribute('data-status')).toBe('error');
  expect(sentences()).toEqual(['Didn’t delete draft.css — failed']);
  await act(async () => failed.click());
  expect(container.querySelector('[data-testid="tool-row"][data-status="error"]')?.textContent).toContain('— failed');
});
