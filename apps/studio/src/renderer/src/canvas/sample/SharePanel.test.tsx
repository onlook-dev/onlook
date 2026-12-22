import '../../testing/dom.js';
import { expect, test } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IconChainLink3 } from '@central-icons-react/round-outlined-radius-1-stroke-1.5/IconChainLink3';
import { FADE } from '@studio/chat-ui';
import { t } from '@studio/i18n';
import type { ShareSnapshot } from '@studio/events';
import { isControlDisabled } from '../../testing/disabled.js';
import { ShareLink, SharePanelSurface, shareUrlStyle } from './SharePanel.js';
import { SHARE_CLICK_TRAVEL_PX, type ShareNotice, type SharePress } from './shareMachine.js';

const LINK = { url: 'https://example.test/s/one', publishedRevision: 'r1' };
const LIVE: ShareSnapshot = { phase: 'shared', ...LINK };
const LONG: ShareSnapshot = { phase: 'shared', url: 'https://example.test/s/a-sample-identifier-far-longer-than-the-right-rail-can-ever-show', publishedRevision: 'r1' };
const noop = (): void => {};

function surface(over: {
  snapshot?: ShareSnapshot | undefined; outOfDate?: boolean; pending?: boolean; copied?: boolean;
  interactive?: boolean; stopping?: boolean; notice?: ShareNotice | null; fixing?: boolean; isFrame?: boolean; detailsInitiallyOpen?: boolean;
  copies?: boolean; turningOn?: boolean;
}): HTMLElement {
  const host = document.createElement('div');
  host.innerHTML = renderToStaticMarkup(<SharePanelSurface snapshot={undefined} outOfDate={false} pending={false} copied={false} command={noop} fix={noop} {...over} />);
  return host;
}

const linkText = (host: HTMLElement): string | undefined => host.querySelector('[data-testid="canvas-share-url"]')?.textContent ?? undefined;
const phase = (host: HTMLElement): string | undefined => host.querySelector('[data-testid="canvas-share-phase"]')?.textContent ?? undefined;
const announced = (host: HTMLElement): string | undefined => host.querySelector('.canvas-share-announcement')?.textContent ?? undefined;
const named = (host: HTMLElement, label: string): Element | null => host.querySelector(`[aria-label="${label}"]`);
const tone = (host: HTMLElement): string | null | undefined => host.querySelector('.canvas-share-dot')?.getAttribute('data-tone');
const toggle = (host: HTMLElement): HTMLInputElement => host.querySelector<HTMLInputElement>('input[role="switch"]')!;
const labels = (host: HTMLElement): (string | null)[] => [...host.querySelectorAll('button')].map((button) => button.textContent);
const control = (host: HTMLElement, label: string): HTMLButtonElement | undefined => [...host.querySelectorAll('button')].find((button) => button.textContent === label);
const line = (host: HTMLElement): HTMLElement => host.querySelector<HTMLElement>('[data-testid="canvas-share-url"]')!;
const drawing = (host: ParentNode): (string | null)[] => [...host.querySelectorAll('path')].map((path) => path.getAttribute('d'));
const drawn = (node: React.JSX.Element): HTMLElement => {
  const host = document.createElement('div');
  host.innerHTML = renderToStaticMarkup(node);
  return host;
};

test('a remembered live card paints its link while the panel is still checking, and honours nothing yet', () => {
  const host = surface({ snapshot: LIVE, interactive: false });
  expect(linkText(host)).toBe('example.test/s/one');
  expect(toggle(host).checked).toBe(true);
  expect(isControlDisabled(toggle(host))).toBe(true);
  expect(isControlDisabled(control(host, t('canvas.share.copy')))).toBe(true);
  expect(isControlDisabled(named(host, t('canvas.share.open')))).toBe(true);
  expect(phase(host)).toBe(t('canvas.share.checking'));
});

test('a panel still resolving shows neither a card nor a settled Not shared', () => {
  const host = surface({ snapshot: undefined, interactive: false });
  expect(linkText(host)).toBeUndefined();
  expect(phase(host)).toBeUndefined();
  expect(host.textContent).not.toContain(t('canvas.share.notShared'));
  expect(toggle(host).checked).toBe(false);
  expect(isControlDisabled(toggle(host))).toBe(true);
});

test('a frame note waits for the run rather than flashing before it', () => {
  expect(surface({ snapshot: undefined, interactive: false, isFrame: true }).textContent).not.toContain(t('canvas.share.visibleData'));
  expect(surface({ snapshot: { phase: 'not-shared' }, isFrame: true }).textContent).toContain(t('canvas.share.visibleData'));
});

test('a takedown in flight hides the link and reads off, with the switch still pressable', () => {
  const host = surface({ snapshot: undefined, stopping: true });
  expect(linkText(host)).toBeUndefined();
  expect(toggle(host).checked).toBe(false);
  expect(isControlDisabled(toggle(host))).toBe(false);
});

test('a press back on during a takedown shows the link and reads on again', () => {
  const host = surface({ snapshot: LIVE, stopping: true, pending: true });
  expect(linkText(host)).toBe('example.test/s/one');
  expect(toggle(host).checked).toBe(true);
  expect(isControlDisabled(toggle(host))).toBe(false);
});

test('a confirmed takedown and a moderated Sample both leave the link gone, and each says which it was', () => {
  const gone = surface({ snapshot: { phase: 'taken-down' } });
  expect(linkText(gone)).toBeUndefined();
  expect(toggle(gone).checked).toBe(false);
  expect(gone.textContent).not.toContain(t('canvas.share.stopFailed'));
  expect(labels(gone)).toEqual([]);
  expect(announced(gone)).toBe(t('canvas.share.takenDown'));

  const moderated = surface({ snapshot: { phase: 'disabled', reason: 'disabled-by-onlook' } });
  expect(linkText(moderated)).toBeUndefined();
  expect(toggle(moderated).checked).toBe(false);
  expect(moderated.textContent).toContain(t('canvas.share.disabledReason'));
  expect(announced(moderated)).toBe(t('canvas.share.disabledReason'));
});

test('a panel with nothing to report announces nothing', () => {
  expect(announced(surface({ snapshot: undefined, interactive: false }))).toBe('');
  expect(announced(surface({ snapshot: undefined, stopping: true }))).toBe('');
  expect(announced(surface({ snapshot: LIVE, interactive: false }))).toBe(t('canvas.share.checking'));
});

test('a takedown that left the link live says so in the status area, in the live tone, with no disclosure to open', () => {
  const host = surface({ snapshot: LIVE, notice: 'still-shared' });
  expect(linkText(host)).toBe('example.test/s/one');
  expect(toggle(host).checked).toBe(true);
  expect(phase(host)).toBe(t('canvas.share.stopFailed'));
  expect(announced(host)).toBe(t('canvas.share.stopFailed'));
  expect(tone(host)).toBe('success');
  expect(control(host, t('canvas.share.details'))).toBeUndefined();
});

test('a stop the provider reports as failed keeps the link, says it is still shared and offers Try again', () => {
  for (const snapshot of [{ ...LIVE, issue: 'stop' } as const, { phase: 'failed', issue: 'stop' } as const]) {
    const host = surface({ snapshot });
    expect(toggle(host).checked).toBe(true);
    expect(phase(host)).toBe(t('canvas.share.stopFailed'));
    expect(tone(host)).toBe('success');
    expect(control(host, t('canvas.share.retry'))).toBeDefined();
    expect(control(host, t('canvas.share.details'))).toBeUndefined();
  }
});

test('no snapshot the panel can hold reads Taking down', () => {
  const phases: ShareSnapshot[] = [
    { phase: 'not-shared' }, { phase: 'signing-in' }, { phase: 'checking' }, { phase: 'publishing' },
    { phase: 'taking-down' }, { phase: 'taken-down' }, LIVE, { phase: 'updating', live: LINK },
    { phase: 'needs-review', findings: ['credential-like'] }, { phase: 'failed', issue: 'publish' },
    { phase: 'disabled', reason: 'disabled-by-onlook' },
  ];
  for (const snapshot of [...phases, undefined]) {
    for (const stopping of [false, true]) {
      expect(surface({ snapshot, stopping }).textContent).not.toContain(t('canvas.share.takingDown'));
    }
  }
});

test('a takedown the provider is still running shows no card and no progress of its own', () => {
  const host = surface({ snapshot: { phase: 'taking-down' } });
  expect(linkText(host)).toBeUndefined();
  expect(host.querySelector('.canvas-share-progress')).toBeNull();
  expect(toggle(host).checked).toBe(false);
});

test('a review carrying no findings counts nothing and offers no fix', () => {
  const empty = surface({ snapshot: { phase: 'needs-review', findings: [] } });
  expect(phase(empty)).toBe(t('canvas.share.needsReview'));
  expect(control(empty, t('canvas.share.fixInChat'))).toBeUndefined();
  expect(control(empty, t('canvas.share.details'))).toBeUndefined();

  const found = surface({ snapshot: { phase: 'needs-review', findings: ['credential-like', 'local-address'] } });
  expect(phase(found)).toBe(t('canvas.share.issues', { count: 2 }));
  expect(control(found, t('canvas.share.fixInChat'))).toBeDefined();
});

test('the live link keeps its copy control through an update, a review and an update failure', () => {
  for (const snapshot of [LIVE, { phase: 'updating', live: LINK } as const, { phase: 'needs-review', findings: ['credential-like'], live: LINK } as const, { ...LIVE, issue: 'update' } as const]) {
    const host = surface({ snapshot });
    expect(linkText(host)).toBe('example.test/s/one');
    expect(isControlDisabled(control(host, t('canvas.share.copy')))).toBe(false);
  }
  expect(control(surface({ snapshot: LIVE, copied: true }), t('canvas.share.copied'))).toBeDefined();
  expect(control(surface({ snapshot: LIVE, outOfDate: true }), t('canvas.share.update'))).toBeDefined();
  expect(control(surface({ snapshot: LIVE }), t('canvas.share.update'))).toBeUndefined();
});

test('the link reads on one line, cut by a fade rather than an ellipsis or a wrap, at any length', () => {
  for (const snapshot of [LIVE, LONG]) {
    const url = line(surface({ snapshot }));
    expect(url.style.whiteSpace).toBe('nowrap');
    expect(url.style.overflow).toBe('hidden');
    expect(url.style.textOverflow).toBe('');
    expect(url.style.overflowWrap).toBe('');
  }
});

test('the link line takes the same class and inline style whatever the link’s length', () => {
  const short = line(surface({ snapshot: LIVE }));
  const long = line(surface({ snapshot: LONG }));
  expect(long.textContent).not.toBe(short.textContent);
  expect(long.className).toBe(short.className);
  expect(long.style.cssText).toBe(short.style.cssText);
  expect(long.parentElement?.className).toBe(short.parentElement?.className);
});

test('a link cut at its box fades at its end, and one that fits carries no fade', () => {
  expect(shareUrlStyle(false).maskImage).toBeUndefined();
  expect(shareUrlStyle(true).maskImage).toBe(FADE.maskImage);
  expect(shareUrlStyle(true).whiteSpace).toBe('nowrap');
});

test('the audience line carries one glyph and no menu affordance', () => {
  const row = surface({ snapshot: LIVE }).querySelector('.canvas-share-audience')!;
  expect(row.textContent).toBe(t('canvas.share.audience'));
  expect(row.querySelectorAll('svg')).toHaveLength(1);
});

test('a card that says the link is still shared never also says there is no link yet', () => {
  const host = surface({ snapshot: { phase: 'failed', issue: 'stop' } });
  expect(phase(host)).toBe(t('canvas.share.stopFailed'));
  expect(host.textContent).not.toContain(t('canvas.share.noLink'));
  expect(host.querySelector('.canvas-share-url')).toBeNull();
  expect(surface({ snapshot: { phase: 'signing-in' } }).querySelector('.canvas-share-url')?.textContent).toBe(t('canvas.share.noLink'));
  expect(surface({ snapshot: LIVE }).querySelector('.canvas-share-url')).not.toBeNull();
});

test('the link line stays text, so a screen reader reads the URL rather than a control name', () => {
  const url = line(surface({ snapshot: LIVE }));
  expect(url.getAttribute('role')).toBeNull();
  expect(url.getAttribute('tabindex')).toBeNull();
  expect(url.getAttribute('aria-label')).toBeNull();
  expect(url.textContent).toBe(LIVE.url.slice('https://'.length));
  expect(url.className).toContain('canvas-share-link-copies');
  expect(url.closest('button')).toBeNull();
  expect(url.querySelector('button,[role="button"],[tabindex]')).toBeNull();
});

test('the link line offers no copy affordance while the panel is still checking', () => {
  const url = line(surface({ snapshot: LIVE, interactive: false }));
  expect(url.className).not.toContain('canvas-share-link-copies');
});

const pointer = (type: string, point: { x: number; y: number }): MouseEvent =>
  new MouseEvent(type, { bubbles: true, clientX: point.x, clientY: point.y });

/** happy-dom carries no font loader, and the one-line measurement awaits `document.fonts.ready` (ONL-3776). */
function measurable(collapsed: boolean): () => void {
  const fonts = document as unknown as { fonts?: unknown };
  const ownFonts = fonts.fonts;
  const ownSelection = document.getSelection;
  fonts.fonts = { ready: Promise.resolve() };
  document.getSelection = () => ({ isCollapsed: collapsed }) as Selection;
  return () => {
    fonts.fonts = ownFonts;
    document.getSelection = ownSelection;
  };
}

async function pressing(gesture: (url: HTMLElement) => void, over: { copyable?: boolean; collapsed?: boolean } = {}): Promise<number> {
  const { copyable = true, collapsed = true } = over;
  const restore = measurable(collapsed);
  let copies = 0;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ShareLink url={LINK.url} interactive copy={copyable ? () => { copies += 1; } : undefined} />));
    await act(async () => gesture(line(host)));
    return copies;
  } finally {
    await act(async () => root.unmount());
    host.remove();
    restore();
  }
}

const at = { x: 40, y: 12 };

async function pressing2(over: Parameters<typeof surface>[0], gesture: (host: HTMLElement) => void): Promise<SharePress[]> {
  const sent: SharePress[] = [];
  const restore = measurable(true);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(
      <SharePanelSurface snapshot={undefined} outOfDate={false} pending={false} copied={false} fix={noop} {...over} command={(value) => { sent.push(value); }} />));
    await act(async () => gesture(host));
    return sent;
  } finally {
    await act(async () => root.unmount());
    host.remove();
    restore();
  }
}

test('the switch sends the command its state offers, including back on mid-takedown', async () => {
  expect(await pressing2({ snapshot: LIVE }, (host) => toggle(host).click())).toEqual(['stop']);
  expect(await pressing2({ snapshot: undefined, stopping: true }, (host) => toggle(host).click())).toEqual(['resume']);
  expect(await pressing2({ snapshot: LIVE, stopping: true }, (host) => toggle(host).click())).toEqual(['stop']);
  expect(await pressing2({ snapshot: { phase: 'not-shared' } }, (host) => toggle(host).click())).toEqual(['share']);
});

test('the Copy link button and the link line send different presses', async () => {
  expect(await pressing2({ snapshot: LIVE }, (host) => control(host, t('canvas.share.copy'))!.click())).toEqual(['copy']);
  expect(await pressing2({ snapshot: LIVE }, (host) => {
    const url = line(host);
    url.dispatchEvent(pointer('pointerdown', at));
    url.dispatchEvent(pointer('click', at));
  })).toEqual(['copy-url']);
});


test('a click that stayed where it started copies the link once', async () => {
  expect(await pressing((url) => {
    url.dispatchEvent(pointer('pointerdown', at));
    url.dispatchEvent(pointer('pointermove', { x: at.x + SHARE_CLICK_TRAVEL_PX, y: at.y }));
    url.dispatchEvent(pointer('click', at));
  })).toBe(1);
});

test('a drag that selected part of the link copies nothing', async () => {
  expect(await pressing((url) => {
    url.dispatchEvent(pointer('pointerdown', at));
    url.dispatchEvent(pointer('pointermove', { x: at.x + 60, y: at.y }));
    url.dispatchEvent(pointer('click', { x: at.x + 60, y: at.y }));
  }, { collapsed: false })).toBe(0);
});

test('a press that travelled and came back copies nothing, selection or not', async () => {
  expect(await pressing((url) => {
    url.dispatchEvent(pointer('pointerdown', at));
    url.dispatchEvent(pointer('pointermove', { x: at.x + SHARE_CLICK_TRAVEL_PX + 1, y: at.y }));
    url.dispatchEvent(pointer('click', at));
  })).toBe(0);
});

test('a click with no press behind it copies nothing', async () => {
  expect(await pressing((url) => { url.dispatchEvent(pointer('click', at)); })).toBe(0);
});

test('the link line copies nothing when the panel would not take the press', async () => {
  expect(await pressing((url) => {
    url.dispatchEvent(pointer('pointerdown', at));
    url.dispatchEvent(pointer('click', at));
  }, { copyable: false })).toBe(0);
});

test('both copy controls go quiet while a takedown the user turned back on is still running', async () => {
  const over = { snapshot: LIVE, stopping: true, pending: true, copies: false } as const;
  expect(isControlDisabled(control(surface(over), t('canvas.share.copy')))).toBe(true);
  expect(line(surface(over)).className).not.toContain('canvas-share-link-copies');
  expect(await pressing2(over, (host) => {
    const url = line(host);
    url.dispatchEvent(pointer('pointerdown', at));
    url.dispatchEvent(pointer('click', at));
  })).toEqual([]);
});

test('the switch reads on under a press the run has not answered yet', () => {
  expect(toggle(surface({ snapshot: { phase: 'not-shared' }, turningOn: true })).checked).toBe(true);
  expect(toggle(surface({ snapshot: { phase: 'taken-down' }, turningOn: true })).checked).toBe(true);
  expect(toggle(surface({ snapshot: { phase: 'not-shared' } })).checked).toBe(false);
});

test('the copy control carries the chain-link-3 glyph', () => {
  const copy = control(surface({ snapshot: LIVE }), t('canvas.share.copy'))!;
  expect(drawing(copy).length).toBeGreaterThan(0);
  expect(drawing(copy)).toEqual(drawing(drawn(<IconChainLink3 mode="raw" />)));
});
