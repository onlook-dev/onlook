import '../../testing/dom.js';
import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { t } from '@studio/i18n';
import type { ShareSnapshot } from '@studio/events';
import { SharePanelSurface } from './SharePanel.js';
import type { ShareNotice } from './shareMachine.js';

const LINK = { url: 'https://example.test/s/one', publishedRevision: 'r1' };
const LIVE: ShareSnapshot = { phase: 'shared', ...LINK };
const noop = (): void => {};

function surface(over: {
  snapshot?: ShareSnapshot | undefined; outOfDate?: boolean; pending?: boolean; copied?: boolean;
  interactive?: boolean; stopping?: boolean; notice?: ShareNotice | null; fixing?: boolean; isFrame?: boolean; detailsInitiallyOpen?: boolean;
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

test('a remembered live card paints its link while the panel is still checking, and honours nothing yet', () => {
  const host = surface({ snapshot: LIVE, interactive: false });
  expect(linkText(host)).toBe('example.test/s/one');
  expect(toggle(host).checked).toBe(true);
  expect(toggle(host).disabled).toBe(true);
  expect(control(host, t('canvas.share.copy'))?.disabled).toBe(true);
  expect(named(host, t('canvas.share.open'))?.hasAttribute('disabled')).toBe(true);
  expect(phase(host)).toBe(t('canvas.share.checking'));
});

test('a panel still resolving shows neither a card nor a settled Not shared', () => {
  const host = surface({ snapshot: undefined, interactive: false });
  expect(linkText(host)).toBeUndefined();
  expect(phase(host)).toBeUndefined();
  expect(host.textContent).not.toContain(t('canvas.share.notShared'));
  expect(toggle(host).checked).toBe(false);
  expect(toggle(host).disabled).toBe(true);
});

test('a frame note waits for the run rather than flashing before it', () => {
  expect(surface({ snapshot: undefined, interactive: false, isFrame: true }).textContent).not.toContain(t('canvas.share.visibleData'));
  expect(surface({ snapshot: { phase: 'not-shared' }, isFrame: true }).textContent).toContain(t('canvas.share.visibleData'));
});

test('a takedown in flight hides the link and reads off, with the switch still pressable', () => {
  const host = surface({ snapshot: undefined, stopping: true });
  expect(linkText(host)).toBeUndefined();
  expect(toggle(host).checked).toBe(false);
  expect(toggle(host).disabled).toBe(false);
});

test('a press back on during a takedown shows the link and reads on again', () => {
  const host = surface({ snapshot: LIVE, stopping: true, pending: true });
  expect(linkText(host)).toBe('example.test/s/one');
  expect(toggle(host).checked).toBe(true);
  expect(toggle(host).disabled).toBe(false);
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
    expect(control(host, t('canvas.share.copy'))?.disabled).toBe(false);
  }
  expect(control(surface({ snapshot: LIVE, copied: true }), t('canvas.share.copied'))).toBeDefined();
  expect(control(surface({ snapshot: LIVE, outOfDate: true }), t('canvas.share.update'))).toBeDefined();
  expect(control(surface({ snapshot: LIVE }), t('canvas.share.update'))).toBeUndefined();
});
