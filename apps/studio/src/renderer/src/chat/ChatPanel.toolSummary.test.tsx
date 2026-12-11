import '../testing/dom.js';
import { expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { ChatPanel } from '@studio/chat-ui';
import { createSessionProjection, type StudioEvent } from '@studio/events';
import { chatStrings } from './chatStrings.js';

it('clears the failure count only on the successful turn and keeps the failed step in its details', async () => {
  const offsetParent = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent');
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get: () => null });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const projection = createSessionProjection();
  const strings = chatStrings('ChatGPT', 'codex', false);
  let seq = 0;
  const stamp = () => ({ sessionId: 'session', seq: ++seq, eventId: `event-${seq}`, ts: seq });
  const start = (turnId: string): StudioEvent[] => [
    { ...stamp(), type: 'turn.started', turnId },
    { ...stamp(), type: 'message.user', turnId, text: 'Update the page' },
  ];
  const end = (turnId: string, stopReason: string): StudioEvent => ({ ...stamp(), type: 'turn.ended', turnId, stopReason });
  const step = (toolCallId: string, name: string, status: 'completed' | 'failed' | 'canceled'): StudioEvent[] => [
    { ...stamp(), type: 'tool.start', toolCallId, name, kind: 'other', title: name, status: 'in_progress' },
    { ...stamp(), type: 'tool.end', toolCallId, status },
  ];
  const draw = async (...events: StudioEvent[]) => {
    const state = projection.append(events);
    await act(async () => root.render(<ChatPanel state={state} connection={{ status: 'ok' }} strings={strings} composerValue="" onComposerChange={() => {}} onSend={() => {}} onInterrupt={() => {}} onRespond={() => {}} onCopy={() => {}} chevronIcon={() => <span />} />));
  };
  const headers = () => [...container.querySelectorAll<HTMLButtonElement>('[data-testid="tool-activity"] > button')];
  const labels = () => headers().map(button => button.textContent);
  try {
    await draw(...start('failed'), ...step('f1', 'mcp__studio__create_frame', 'failed'), ...step('f2', 'mcp__studio__list_frames', 'completed'), end('failed', 'failed'));
    expect(labels()).toEqual(['Ran 2 steps, 1 failed']);

    await draw(...start('recovered'), ...step('r1', 'mcp__studio__capture_frame', 'failed'), ...step('r2', 'mcp__studio__list_frames', 'completed'), ...step('r3', 'mcp__studio__create_frame', 'completed'));
    expect(labels()).toEqual(['Ran 2 steps, 1 failed', 'Ran 3 steps, 1 failed']);
    await act(async () => headers()[1]!.click());
    await draw(end('recovered', 'completed'));
    expect(labels()).toEqual(['Ran 2 steps, 1 failed', 'Ran 3 steps']);
    expect(headers()[1]?.getAttribute('data-status')).toBe('completed');
    expect(headers()[1]?.getAttribute('aria-expanded')).toBe('true');
    expect(headers()[1]?.parentElement?.querySelector('[data-testid="tool-row"][data-status="error"]')?.textContent).toContain('failed');

    await draw(...start('stopped'), ...step('s1', 'mcp__studio__capture_frame', 'failed'), ...step('s2', 'mcp__studio__list_frames', 'canceled'), end('recovered', 'completed'), end('stopped', 'interrupted'));
    expect(labels()).toEqual(['Ran 2 steps, 1 failed', 'Ran 3 steps', 'Ran 2 steps, 1 failed']);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    if (offsetParent) Object.defineProperty(HTMLElement.prototype, 'offsetParent', offsetParent);
    else Reflect.deleteProperty(HTMLElement.prototype, 'offsetParent');
  }
});
