import { takeComplaints } from '../../testing/dom.js';
import { afterEach, expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { PreviewAction, PreviewState } from '@studio/events';
import { Preview } from './Preview.js';

let root: Root | undefined;
let container: HTMLDivElement | undefined;
const STATE: PreviewState = { id: 'preview-1', name: 'Home', url: 'http://localhost:3000/', phase: 'ready', placement: 'attached', revision: 1, canGoBack: false, canGoForward: false };

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  expect(takeComplaints()).toEqual([]);
});

async function mount(state = STATE) {
  const actions: PreviewAction[] = [];
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => { root!.render(<Preview state={state} onAction={action => actions.push(action)} />); });
  return { actions, input: container.querySelector('input')!, form: container.querySelector('form')! };
}

it('typing and cancelling produce zero navigation actions, and submit produces exactly one synchronously', async () => {
  const { actions, input, form } = await mount();
  await act(async () => { input.focus(); });
  input.value = 'http://localhost:3000/about';
  await act(async () => { input.dispatchEvent(new Event('input', { bubbles: true })); });
  expect(actions).toEqual([]);
  await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    expect(actions).toEqual([{ kind: 'navigate', url: 'http://localhost:3000/about' }]); });
  await act(async () => { input.focus(); input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
  expect(actions).toHaveLength(1);
  expect(input.value).toBe(STATE.url);
});

it('disables unavailable history and sends each toolbar press once without a timer', async () => {
  const { actions } = await mount();
  const buttons = [...container!.querySelectorAll('button')];
  expect(buttons[0]?.disabled).toBe(true);
  expect(buttons[1]?.disabled).toBe(true);
  await act(async () => { buttons[2]!.click(); expect(actions).toEqual([{ kind: 'reload' }]); });
  await act(async () => { container!.querySelector<HTMLButtonElement>('[data-testid="preview-transfer"]')!.click();
    expect(actions).toEqual([{ kind: 'reload' }, { kind: 'detach' }]); });
});

it('shows a recoverable error and offers return to tab in a detached window', async () => {
  const { actions } = await mount({ ...STATE, placement: 'detached', phase: 'failed' });
  expect(container!.querySelector('[role="alert"]')).not.toBeNull();
  expect(container!.querySelector('[role="tab"]')?.textContent).toContain('Home');
  await act(async () => { container!.querySelector<HTMLButtonElement>('[data-testid="preview-transfer"]')!.click(); });
  expect(actions).toEqual([{ kind: 'attach' }]);
});

it('clears an invalid address on blur so the restored address can be submitted', async () => {
  const { actions, input, form } = await mount();
  await act(async () => { input.focus(); });
  input.value = 'file:///tmp/page.html';
  await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  expect(input.validationMessage).not.toBe('');
  expect(actions).toEqual([]);
  await act(async () => { input.blur(); });
  expect(input.validationMessage).toBe('');
  expect(input.value).toBe(STATE.url);
  await act(async () => { input.focus(); form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  expect(actions).toEqual([{ kind: 'navigate', url: STATE.url }]);
});
