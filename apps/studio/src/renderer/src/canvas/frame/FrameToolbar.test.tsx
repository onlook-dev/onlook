import { takeComplaints } from '../../testing/dom.js';
import { afterEach, expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { FrameToolbar } from './FrameToolbar.js';
import { useCanvasStore } from '../store.js';
import type { FrameNodeData } from '../model.js';
import type { WindowControlsEdge } from '@studio/events';
import { seedFlags } from '../../flags/store.js';
import { installBridge } from '../../testing/bridge.js';
import { macGlyphsIn } from '../../testing/keyGlyphs.js';

const URL = 'http://localhost:3000/';
let root: Root | undefined;
let container: HTMLDivElement | undefined;
const phases: boolean[] = [];

const DATA: FrameNodeData = {
  name: 'Home',
  homeUrl: URL,
  currentUrl: URL,
  health: 'live',
  title: 'Home',
  canGoBack: true,
  canGoForward: true,
};

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  phases.length = 0;
  seedFlags();
  expect(takeComplaints()).toEqual([]);
});

async function mount({ data = DATA, compact = false, prefersFrameName = compact, below = false, hasControls = true, needsRecovery = false, onRefresh = () => {} }: {
  data?: FrameNodeData;
  compact?: boolean;
  prefersFrameName?: boolean;
  below?: boolean;
  hasControls?: boolean;
  needsRecovery?: boolean;
  onRefresh?: () => void;
} = {}) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <FrameToolbar
        frameId="frame-a"
        data={data}
        webviewRef={{ current: null }}
        isAddressOccluded={false}
        compact={compact}
        prefersFrameName={prefersFrameName}
        below={below}
        isAccented={false}
        hasControls={hasControls}
        needsRecovery={needsRecovery}
        onRefresh={onRefresh}
        onAddressEditChange={(isEditing) => phases.push(isEditing)}
        refreshNonce={0}
      />,
    );
  });
  const pill = container.querySelector<HTMLElement>('[data-testid="frame-url"]');
  // A `mock.module` replaces a module for the whole process, so a run that loads FrameNode's tests first renders their stand-in here.
  if (pill === null) throw new Error('FrameToolbar was replaced by another file’s mock: run this file on its own, as the unit runner does');
  return pill;
}

const field = () => container?.querySelector<HTMLInputElement>('[data-testid="frame-url-input"]') ?? null;

it('keeps Preview absent by default and shows it only when enabled', async () => {
  seedFlags();
  await mount();
  expect(container!.querySelector('[data-testid="frame-preview"]')).toBeNull();
  await act(async () => seedFlags({ 'preview-window': true }));
  expect(container!.querySelector('[data-testid="frame-preview"]')).not.toBeNull();
  await act(async () => seedFlags());
  expect(container!.querySelector('[data-testid="frame-preview"]')).toBeNull();
});

it('lets the name wrap in a narrow Frame without changing its address field', async () => {
  const pill = await mount({ compact: true, data: { ...DATA, currentUrl: `${URL}pricing`, title: 'Pricing' } });
  const name = pill.querySelector('span[title="Pricing · Home"]');
  expect(name?.textContent).toBe('Pricing · Home');
  expect(name?.parentElement?.style.lineHeight).toBe('16px');
  // Breaking anywhere split the name mid-word; `auto-phrase` is what keeps Japanese off a word's middle too (ONL-3650, ONL-3139).
  expect((name as HTMLElement).style.overflowWrap).not.toBe('anywhere');
  expect(name?.parentElement?.style.wordBreak).toBe('auto-phrase');
  expect(name?.parentElement?.style.overflowWrap).toBe('normal');
  await act(async () => { pill.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
  expect(field()?.value).toBe(`${URL}pricing`);
});

it('shows the page on screen without losing the saved Frame name', async () => {
  const pill = await mount({ data: { ...DATA, currentUrl: `${URL}pricing`, title: 'Pricing' } });
  expect(pill.textContent?.trim()).toBe('Pricing · Home');
});

it('spends the URL reserve on the name once a narrow Frame keeps its controls', async () => {
  const pill = await mount({ prefersFrameName: true, data: { ...DATA, title: 'Welcome' } });
  const name = pill.querySelector<HTMLElement>('span[title="Welcome · Home"]')!;
  expect(name.parentElement?.style.paddingLeft).toBe('var(--spacing-1)');
});

it('holds the reserve open while the toolbar still shows the whole label', async () => {
  const pill = await mount({ data: { ...DATA, title: 'Welcome' } });
  const name = pill.querySelector<HTMLElement>('span[title="Welcome · Home"]')!;
  expect(name.parentElement?.style.paddingLeft).toBe('var(--spacing-5)');
});

it.each(['compact', 'prefersFrameName', 'below'] as const)('prioritizes the saved home-page name with %s', async (placement) => {
  const pill = await mount({ [placement]: true, data: { ...DATA, title: 'Welcome' } });
  expect(pill.querySelector('span[title="Welcome · Home"]')?.textContent).toBe('Home');
});

it('shows the current address when the destination has no useful title', async () => {
  const pill = await mount({ data: { ...DATA, currentUrl: `${URL}pricing` } });
  expect(pill.textContent?.trim()).toBe('localhost:3000/pricing');
});

it('leaves the saved name in place before the configured page reports a title', async () => {
  const pill = await mount({ data: { ...DATA, title: '' } });
  expect(pill.textContent?.trim()).toBe('Home');
});

it('does not promote the previous page title while a new page loads', async () => {
  const pill = await mount({ data: { ...DATA, currentUrl: `${URL}pricing`, title: 'Welcome', health: 'loading' } });
  expect(pill.textContent?.trim()).toBe('localhost:3000/pricing');
});

it('includes the hash route in the address fallback', async () => {
  const pill = await mount({ data: { ...DATA, currentUrl: `${URL}#/pricing` } });
  expect(pill.textContent?.trim()).toBe('localhost:3000#/pricing');
});

it('keeps Reload reachable in a selected compact Frame that needs recovery (ONL-3415)', async () => {
  let reloads = 0;
  await mount({ compact: true, needsRecovery: true, onRefresh: () => { reloads += 1; } });
  const reload = container!.querySelector<HTMLButtonElement>('[data-testid="frame-reload"]');
  expect(reload).not.toBeNull();
  expect(container!.querySelector('[data-testid="frame-back"]')).toBeNull();
  expect(container!.querySelector('[data-testid="frame-forward"]')).toBeNull();
  await act(async () => reload!.click());
  expect(reloads).toBe(1);
});

for (const { what, props } of [
  { what: 'a healthy compact Frame', props: { compact: true } },
  { what: 'an unselected compact Frame', props: { compact: true, hasControls: false, needsRecovery: true } },
]) {
  it(`leaves ${what} toolbar with its name and nothing else`, async () => {
    await mount(props);
    expect(container!.querySelector('[data-testid="frame-reload"]')).toBeNull();
    expect(container!.querySelector('[data-testid="frame-url"]')).not.toBeNull();
  });
}

/** This DOM reports a typed value to React on the key events around it, so a keystroke carries all three. */
async function type(text: string) {
  const input = field()!;
  await act(async () => {
    input.focus();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: text.at(-1)!, bubbles: true }));
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keyup', { key: text.at(-1)!, bubbles: true }));
  });
}

async function openField() {
  const pill = await mount();
  await act(async () => { pill.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
  expect(field() === null).toBe(false);
  expect(phases).toEqual([true]);
}

it('selects the current address when the field opens', async () => {
  await openField();
  const input = field()!;
  expect(document.activeElement).toBe(input);
  expect([input.selectionStart, input.selectionEnd]).toEqual([0, URL.length]);
});

it('tells the node the address is open, and that it has closed again on Escape', async () => {
  await openField();
  await type('http://localhost:3000/next');
  expect(phases).toEqual([true]);
  await act(async () => { field()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
  expect(field() === null).toBe(true);
  expect(phases).toEqual([true, false]);
});

it('closes the address on a commit and on a blur, and abandons what blur left', async () => {
  const committed: string[] = [];
  useCanvasStore.setState({ commitAddress: (_id, url) => { committed.push(url); } });
  await openField();
  await type('localhost:4000/shop');
  await act(async () => { field()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  expect(committed).toEqual(['http://localhost:4000/shop']);
  expect(phases).toEqual([true, false]);

  await act(async () => { container!.querySelector<HTMLElement>('[data-testid="frame-url"]')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
  await act(async () => { field()!.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); });
  expect(field() === null).toBe(true);
  expect(committed).toEqual(['http://localhost:4000/shop']);
  expect(phases).toEqual([true, false, true, false]);
});

it('keeps an unparseable address open, with what was typed', async () => {
  await openField();
  await type('   ');
  await act(async () => { field()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  expect(field()?.value).toBe('   ');
  expect(phases).toEqual([true]);
});

it('reports the address closed when the bar leaves with it open', async () => {
  await openField();
  await act(async () => { root?.unmount(); });
  root = undefined;
  expect(phases).toEqual([true, false]);
});

/** The Frame menu and the Reload tooltip are the bar's only key legends. */
async function legendsWith(controls: WindowControlsEdge): Promise<string> {
  const previous = window.studio;
  installBridge({ windowControls: controls });
  try {
    await mount();
    const more = container!.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]');
    if (more === null) throw new Error('The Frame toolbar rendered no menu button');
    await act(async () => more.click());
    const rows = [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent ?? '');
    return [...rows, container!.textContent ?? ''].join(' ');
  } finally {
    window.studio = previous;
  }
}

it('draws the Mac glyphs where the window buttons lead (ONL-3187)', async () => {
  const legends = await legendsWith('leading');
  expect(legends).toContain('⌘D');
  expect(legends).toContain('⌫');
});

it('names its keys instead of drawing Mac glyphs where the window buttons trail (ONL-3187)', async () => {
  const legends = await legendsWith('trailing');
  expect(macGlyphsIn(legends)).toEqual([]);
  expect(legends).toContain('Ctrl+D');
  expect(legends).toContain('Backspace');
});
