import '../testing/dom.js';
import { expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { ChatPanel } from '@studio/chat-ui';
import { createSessionProjection, SUGGEST_NEXT_TASKS_TOOL, transcriptStructureOf, type SessionState, type StudioEvent } from '@studio/events';
import { chatStrings } from './chatStrings.js';

it('copies the latest reply from a relocated task footer after a text-only update', async () => {
  const fonts = Object.getOwnPropertyDescriptor(document, 'fonts');
  const offsetParent = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent');
  Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: Promise.resolve() } });
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get: () => null });
  const stamp = (seq: number) => ({ sessionId: 'session', seq, eventId: `event-${seq}`, ts: 1000 });
  const events: StudioEvent[] = [
    { ...stamp(1), type: 'turn.started', turnId: 'first' },
    { ...stamp(2), type: 'message.user', turnId: 'first', text: 'Adjust the spacing' },
    { ...stamp(3), type: 'text.start', blockId: 'reply' },
    { ...stamp(4), type: 'text.end', blockId: 'reply', text: 'Original reply.' },
    { ...stamp(5), type: 'tool.start', toolCallId: 'offer', name: SUGGEST_NEXT_TASKS_TOOL, kind: 'other', title: 'Next tasks', status: 'completed', input: { tasks: [{ title: 'Add a footer', line: 'Add links below the page.' }] } },
    { ...stamp(6), type: 'turn.ended', turnId: 'first' },
    { ...stamp(7), type: 'message.user', turnId: 'second', text: 'Add a footer', origin: 'suggestion' },
    { ...stamp(8), type: 'turn.started', turnId: 'second' },
    { ...stamp(9), type: 'turn.ended', turnId: 'second' },
  ];
  const projection = createSessionProjection();
  const first = projection.append(events);
  const copies: string[] = [];
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const strings = chatStrings('Onlook Agent', 'codex', false);
  const render = (state: SessionState) => act(async () => root.render(
    <ChatPanel state={state} connection={{ status: 'ok' }} strings={strings} composerValue="" onComposerChange={() => {}} onSend={() => {}} onInterrupt={() => {}} onRespond={() => {}} onCopy={text => { copies.push(text); }} chevronIcon={() => <span />} />,
  ));
  const copy = (): void => {
    const button = container.querySelector<HTMLButtonElement>('[data-testid="chat-next-task-footer"] [data-testid="chat-response-copy"]');
    expect(button).not.toBeNull();
    button!.click();
  };
  try {
    await render(first);
    await act(async () => copy());
    const next = projection.append([{ ...stamp(10), type: 'text.delta', blockId: 'reply', delta: ' Updated.' }]);
    expect(transcriptStructureOf(next.items)).toBe(transcriptStructureOf(first.items));
    await render(next);
    await act(async () => copy());
    expect(copies).toEqual(['Original reply.', 'Original reply. Updated.']);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    if (fonts) Object.defineProperty(document, 'fonts', fonts);
    else Reflect.deleteProperty(document, 'fonts');
    if (offsetParent) Object.defineProperty(HTMLElement.prototype, 'offsetParent', offsetParent);
    else Reflect.deleteProperty(HTMLElement.prototype, 'offsetParent');
  }
});
