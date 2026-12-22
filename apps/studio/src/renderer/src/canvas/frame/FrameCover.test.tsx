import { takeComplaints } from '../../testing/dom.js';
import { afterEach, expect, it } from 'bun:test';
import { activeLocale, setLocale } from '@studio/i18n';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { FrameCover, type FrameCoverProps } from './FrameCover.js';
import type { CoverAction } from './coverState.js';
import { isControlDisabled } from '../../testing/disabled.js';

let root: Root | undefined;
let container: HTMLDivElement | undefined;
const initialLocale = activeLocale();

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  setLocale(initialLocale);
  expect(takeComplaints()).toEqual([]);
});

async function mount(props: Partial<FrameCoverProps> = {}, bubbledKeys: string[] = [], onClick = () => {}) {
  container = document.createElement('div');
  document.body.append(container);
  container.addEventListener('keydown', (event) => bubbledKeys.push(event.key));
  container.addEventListener('click', onClick);
  const surface = document.createElement('div');
  container.append(surface);
  root = createRoot(surface);
  const render = async (next?: Partial<FrameCoverProps>) => await act(async () => root!.render(
    <FrameCover cover="page-crashed" actions={['restart']} width={98} height={211} url="http://localhost:3000/page" homeUrl="http://localhost:3000/" onAction={() => {}} {...props} {...next} />,
  ));
  await render();
  return render;
}

const RECOVERY = [
  { cover: 'page-crashed', actions: ['restart'], action: 'restart', label: 'Restart' },
  { cover: 'nothing', actions: ['ask-agent', 'try-again'], action: 'try-again', label: 'Try again' },
] as const;

for (const [width, height] of [[90, 195], [195, 211], [480, 300]] as const) {
  it(`shows the stopped message and both recovery actions at ${String(width)} px`, async () => {
    const pressed: CoverAction[] = [];
    await mount({ cover: 'stopped', actions: ['restart', 'ask-agent'], width, height, onAction: (action) => pressed.push(action) });
    expect(container!.querySelector('h4,h3,h2')?.textContent).toBe('Your app stopped');
    const buttons = [...container!.querySelectorAll('button')];
    expect(buttons.map((button) => button.textContent)).toEqual(['Restart', 'Ask the agent']);
    await act(async () => { for (const button of buttons) button.click(); });
    expect(pressed).toEqual(['restart', 'ask-agent']);
  });
}

it('keeps Restart focused when a stopped Frame gains room for its message', async () => {
  const render = await mount({ cover: 'stopped', actions: ['restart', 'ask-agent'], width: 100, height: 155 });
  const restart = container!.querySelector<HTMLButtonElement>('button[data-action="restart"]')!;
  restart.focus();
  await render({ height: 156 });
  expect(document.activeElement).toBe(restart);
});

it('keeps the existing fallback when the stopped Frame is too narrow for the stack', async () => {
  await mount({ cover: 'stopped', actions: ['restart', 'ask-agent'], width: 87, height: 195 });
  expect(container!.querySelector('[data-testid="frame-cover-mark"]')).not.toBeNull();
  expect(container!.querySelector('button')).toBeNull();
});

it('lets Enter and Space belong to the stopped phone actions, not the Canvas', async () => {
  const bubbledKeys: string[] = [];
  await mount({ cover: 'stopped', actions: ['restart', 'ask-agent'], width: 90, height: 195 }, bubbledKeys);
  for (const button of container!.querySelectorAll('button')) {
    for (const key of ['Enter', ' ']) {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      await act(async () => button.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(false);
    }
  }
  expect(bubbledKeys).toEqual([]);
});

it('keeps Restart enabled while Ask sends and shows a failed send on the phone', async () => {
  const render = await mount({ cover: 'stopped', actions: ['restart', 'ask-agent'], width: 88, height: 156, isAsking: true });
  const restart = container!.querySelector<HTMLButtonElement>('button[data-action="restart"]')!;
  const ask = container!.querySelector<HTMLButtonElement>('button[data-action="ask-agent"]')!;
  expect(isControlDisabled(restart)).toBe(false);
  expect(isControlDisabled(ask)).toBe(true);
  await render({ isAsking: false, askFailed: true });
  expect(isControlDisabled(ask)).toBe(false);
  expect(container!.querySelector('[role="alert"]')?.textContent).toBe('Couldn’t send.');
});

for (const { cover, actions, action, label } of RECOVERY) {
  for (const { width, height, band } of [
    { width: 98, height: 211, band: 'art' },
    { width: 195, height: 422, band: 'short' },
    { width: 170, height: 120, band: 'title' },
    { width: 100, height: 70, band: 'art' },
    { width: 96, height: 44, band: 'art' },
  ]) {
    it(`keeps ${label} named and usable for ${cover} at ${String(width)}×${String(height)} (ONL-3415)`, async () => {
      const pressed: CoverAction[] = [];
      await mount({ cover, actions: [action, ...actions.filter((candidate) => candidate !== action)], width, height, onAction: (pressedAction) => pressed.push(pressedAction) });
      expect(container!.querySelector('[data-testid="frame-cover"]')?.getAttribute('data-band')).toBe(band);
      const button = container!.querySelector<HTMLButtonElement>(`button[data-action="${action}"]`)!;
      expect(button).not.toBeNull();
      expect(button.textContent).toBe(label);
      expect(isControlDisabled(button)).toBe(false);
      expect(container!.querySelectorAll('button')).toHaveLength(1);
      expect(container!.querySelector('[data-testid="frame-cover-mark"]')).toBeNull();
      expect(pressed).toEqual([]);
      await act(async () => button.click());
      expect(pressed).toEqual([action]);
    });
  }

  for (const key of ['Enter', ' ']) {
    it(`stops ${JSON.stringify(key)} and click bubbling from compact ${label}`, async () => {
      const bubbledKeys: string[] = [];
      const pressed: CoverAction[] = [];
      let bubbledClicks = 0;
      await mount({ cover, actions, onAction: (pressedAction) => pressed.push(pressedAction) }, bubbledKeys, () => { bubbledClicks += 1; });
      const button = container!.querySelector<HTMLButtonElement>(`button[data-action="${action}"]`)!;
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      await act(async () => button.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(false);
      expect(bubbledKeys).toEqual([]);
      expect(pressed).toEqual([]);
      await act(async () => button.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
      expect(bubbledKeys).toEqual(['ArrowRight']);
      await act(async () => button.click());
      expect(bubbledClicks).toBe(0);
      expect(pressed).toEqual([action]);
    });
  }

  for (const size of [{ width: 48, height: 60 }, { width: 95, height: 211 }, { width: 98, height: 43 }]) {
    it(`leaves ${cover} as a non-action mark at ${String(size.width)}×${String(size.height)}`, async () => {
      await mount({ cover, actions, ...size });
      expect(container!.querySelector('[data-testid="frame-cover-mark"]')).not.toBeNull();
      expect(container!.querySelector('button')).toBeNull();
      expect(container!.querySelector('[data-action]')).toBeNull();
    });
  }
}

for (const actions of [[], ['ask-agent'], ['start'], ['back']] as const) {
  it(`keeps a non-action mark without a compact recovery action: ${JSON.stringify(actions)}`, async () => {
    await mount({ actions });
    expect(container!.querySelector('[data-testid="frame-cover-mark"]')).not.toBeNull();
    expect(container!.querySelector('button')).toBeNull();
    expect(container!.querySelector('[data-action]')).toBeNull();
  });
}

for (const { locale, title, body, portTitle } of [
  { locale: 'en', title: 'Another app is using {host}', body: 'This address isn’t serving this project’s app.', portTitle: 'Port {port} is in use' },
  { locale: 'ja', title: '別のアプリが {host} を使用しています', body: 'このアドレスで動いているのは、このプロジェクトのアプリではありません。', portTitle: 'ポート {port} は使用中です' },
  { locale: 'zh-CN', title: '另一个应用正在使用 {host}', body: '此地址运行的不是这个项目的应用。', portTitle: '端口 {port} 已被占用' },
] as const) {
  for (const { width, height, band } of [
    { width: 718, height: 466, band: 'full' },
    { width: 400, height: 300, band: 'plain' },
    { width: 240, height: 200, band: 'short' },
  ]) {
    for (const { url, host } of [
      { url: 'http://preview.example/page', host: 'preview.example' },
      { url: 'https://preview.example/page', host: 'preview.example' },
      { url: 'https://preview.example:8443/page', host: 'preview.example:8443' },
      { url: 'http://preview.localhost:3000/page', host: 'preview.localhost:3000' },
    ]) {
      it(`names the host for an occupied address in ${locale} at ${band}: ${url} (ONL-3394)`, async () => {
        setLocale(locale);
        const pressed: CoverAction[] = [];
        await mount({ cover: 'port-taken', actions: ['ask-agent'], url, homeUrl: url, width, height, onAction: (action) => pressed.push(action) });
        expect(container!.querySelector('[data-testid="frame-cover"]')?.getAttribute('data-band')).toBe(band);
        expect(container!.querySelector('h2, h3, h4')?.textContent).toBe(title.replace('{host}', host));
        expect(container!.textContent?.includes(body)).toBe(band !== 'short');
        const button = container!.querySelector<HTMLButtonElement>('button[data-action="ask-agent"]')!;
        expect(isControlDisabled(button)).toBe(false);
        await act(async () => button.click());
        expect(pressed).toEqual(['ask-agent']);
      });
    }
  }

  for (const { url, port } of [
    { url: 'http://localhost:3000/page', port: '3000' },
    { url: 'http://127.0.0.1/page', port: '80' },
    { url: 'https://[::1]/page', port: '443' },
    { url: 'http://localhost:80/page', port: '80' },
    { url: 'https://localhost:443/page', port: '443' },
    { url: 'https://localhost:80/page', port: '80' },
    { url: 'http://localhost:443/page', port: '443' },
  ]) {
    it(`names the effective loopback port in ${locale}: ${url}`, async () => {
      setLocale(locale);
      await mount({ cover: 'port-taken', actions: ['ask-agent'], url, width: 718, height: 466 });
      expect(container!.querySelector('h2')?.textContent).toBe(portTitle.replace('{port}', port));
      expect(container!.textContent).not.toContain(body);
    });
  }
}
