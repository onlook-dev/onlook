import { afterEach, expect, test } from 'bun:test';
import { takeComplaints } from '../testing/dom.js';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { InlineElementBubble, type InlineElementBubbleProps } from '@studio/chat-ui';

let root: Root;
let container: HTMLElement;

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  expect(takeComplaints()).toEqual([]);
});

async function say(status?: NonNullable<InlineElementBubbleProps['status']>): Promise<void> {
  await act(async () => {
    root.render(<InlineElementBubble strings={{ placeholder: 'Ask' }} draft="" surface="layer" onDraftChange={() => {}} onSubmit={() => {}} onDismiss={() => {}} {...(status === undefined ? {} : { status })} />);
  });
  await act(async () => { await Bun.sleep(200); });
}

const spoken = (role: 'alert' | 'status'): string => [...document.querySelectorAll(`[role="${role}"]`)].map((region) => region.textContent).join(' ');

const LIBRARY_CSS = readFileSync(fileURLToPath(import.meta.resolve('@astryxdesign/core/astryx.css')), 'utf8');

/** The band is the only part of the composer drawn beside its body, and it carries no name of its own to look up. */
const bands = (): Element[] => [...container.querySelector('[data-testid="inline-element-bubble-composer"]')!.children].slice(1);

/** happy-dom loads no stylesheet, so the colour is read out of the library's own rule for each class. */
function paintedWith(band: Element, token: string): boolean {
  return [...band.classList].some((name) => LIBRARY_CSS.match(new RegExp(`\\.${name}(?![\\w-])[^{}]*\\{[^{}]*background-color:var\\(${token}\\)`, 'u')) !== null);
}

test('nothing to say draws no band, and a refusal and a failure each draw one in their own colour', async () => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await say();
  expect(bands()).toHaveLength(0);
  await say({ type: 'warning', message: 'Only 10 elements at a time' });
  expect(bands().map((band) => band.textContent)).toEqual(['Only 10 elements at a time']);
  expect(paintedWith(bands()[0]!, '--color-warning-muted')).toBe(true);
  expect(paintedWith(bands()[0]!, '--color-error-muted')).toBe(false);
  await say({ type: 'error', message: 'That did not reach the session' });
  expect(bands().map((band) => band.textContent)).toEqual(['That did not reach the session']);
  expect(paintedWith(bands()[0]!, '--color-error-muted')).toBe(true);
  expect(paintedWith(bands()[0]!, '--color-warning-muted')).toBe(false);
  await say();
  expect(bands()).toHaveLength(0);
});

test('a refused gather is announced politely and a send failure assertively', async () => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await say();
  await say({ type: 'warning', message: 'Only 10 elements at a time' });
  expect(spoken('status')).toContain('Only 10 elements at a time');
  expect(spoken('alert')).not.toContain('Only 10 elements at a time');
  await say({ type: 'error', message: 'That did not reach the session' });
  expect(spoken('alert')).toContain('That did not reach the session');
});
