import '../testing/dom.js';
import { afterEach, expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CanvasNotice, showCanvasNotice } from './CanvasNotice.js';

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
});

it('shows the newest notice above the toolbar', async () => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(<CanvasNotice />));
  expect(container.querySelector('[data-testid="canvas-notice"]')).toBeNull();
  await act(async () => { showCanvasNotice('Frame reloaded'); showCanvasNotice('2 Frames reloaded'); });
  expect(container.querySelector('[data-testid="canvas-notice"]')?.textContent).toBe('2 Frames reloaded');
});
