import { takeComplaints } from '../../testing/dom.js';
import { afterEach, expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { PreviewAction, PreviewState } from '@studio/events';
import { Preview } from './Preview.js';
import { Tab } from '../tabs/Tab.js';
import { t } from '@studio/i18n';
import { isControlDisabled } from '../../testing/disabled.js';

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
  expect(isControlDisabled(buttons[0])).toBe(true);
  expect(isControlDisabled(buttons[1])).toBe(true);
  await act(async () => { buttons[2]!.click(); expect(actions).toEqual([{ kind: 'reload' }]); });
  await act(async () => { container!.querySelector<HTMLButtonElement>('[data-testid="preview-transfer"]')!.click();
    expect(actions).toEqual([{ kind: 'reload' }, { kind: 'detach' }]); });
});

it('keeps the spent arrows disabled and gains history without a sheet hover rule on the address', async () => {
  await mount();
  const spent = [...container!.querySelectorAll('button')];
  expect([isControlDisabled(spent[0]), isControlDisabled(spent[1])]).toEqual([true, true]);
  await act(async () => { root!.render(<Preview state={{ ...STATE, canGoBack: true, canGoForward: true }} onAction={() => undefined} />); });
  const live = [...container!.querySelectorAll('button')];
  expect([isControlDisabled(live[0]), isControlDisabled(live[1])]).toEqual([false, false]);
  const sheet = await Bun.file(new URL('./preview.css', import.meta.url)).text();
  expect(sheet).not.toContain('.preview-address:hover');
  expect(sheet).toMatch(/@layer app \{[^}]*\.preview-toolbar button:is\(:disabled, \[aria-disabled='true'\]\) \{[^}]*cursor: default/);
});

it('shows a recoverable error and offers return to tab in a detached window', async () => {
  const { actions } = await mount({ ...STATE, placement: 'detached', phase: 'failed' });
  expect(container!.querySelector('[role="alert"]')).not.toBeNull();
  expect(container!.querySelector('[role="tab"]')?.textContent).toContain('Home');
  await act(async () => { container!.querySelector<HTMLButtonElement>('[data-testid="preview-transfer"]')!.click(); });
  expect(actions).toEqual([{ kind: 'attach' }]);
});

it('shows recovery actions in order and sends one immediate intent per press', async () => {
  for (const [recovery, labels, kinds] of [
    ['both', [t('frame.preview.startApp'), t('frame.nav.reload')], ['start-app', 'reload']],
    ['start', [t('frame.preview.startApp')], ['start-app']],
    ['reload', [t('frame.nav.reload')], ['reload']],
  ] as const) {
    if (root) { await act(async () => root?.unmount()); container?.remove(); }
    const { actions } = await mount({ ...STATE, phase: 'failed', recovery });
    const buttons = Array.from(container!.querySelectorAll<HTMLButtonElement>('[role="alert"] button'));
    expect(buttons.map(button => button.textContent)).toEqual([...labels]);
    await act(async () => {
      buttons.forEach(button => button.click());
      expect(actions.map(action => action.kind)).toEqual([...kinds]);
    });
  }
});

it('keeps loading accessible without a visible status or error actions', async () => {
  await mount({ ...STATE, phase: 'loading' });
  expect(container!.querySelector('nav')?.getAttribute('aria-busy')).toBe('true');
  expect(container!.querySelector('nav output, [role="alert"]')).toBeNull();
  expect(container!.querySelectorAll('nav button')).toHaveLength(4);
});

it('shares the attached play glyph and standard tab close glyph with detached Preview', async () => {
  await mount({ ...STATE, placement: 'detached' });
  const play = '[data-testid="tab-preview-play"]';
  const close = '[data-testid="tab-close-glyph"]';
  const detachedPlay = container!.querySelector(play)?.outerHTML;
  const detachedClose = container!.querySelector(close)?.outerHTML;
  expect(detachedPlay).toBeTruthy();
  expect(detachedClose).toBeTruthy();
  const noop = () => undefined;
  await act(async () => root!.render(<Tab tab={{ id: STATE.id, name: STATE.name, isPreview: true }} phase={0} isActive isFirst isHovered={false} isEditing={false}
    onSelect={noop} onClose={noop} onReload={noop} onBeginRename={noop} onCommitRename={noop} onCancelRename={noop} onHover={noop} />));
  expect(container!.querySelector(play)?.outerHTML).toBe(detachedPlay);
  expect(container!.querySelector(close)?.outerHTML).toBe(detachedClose);
  await act(async () => root!.render(<Tab tab={{ id: 'project', name: 'Project' }} phase={0} isActive isFirst isHovered={false} isEditing={false}
    onSelect={noop} onClose={noop} onReload={noop} onBeginRename={noop} onCommitRename={noop} onCancelRename={noop} onHover={noop} />));
  expect(container!.querySelector(close)?.outerHTML).toBe(detachedClose);
  expect(container!.querySelector(play)).toBeNull();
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
