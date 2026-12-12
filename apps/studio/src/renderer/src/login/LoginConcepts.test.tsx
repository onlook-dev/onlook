import '../testing/dom.js';
import { expect, spyOn, test } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { TourScene } from '../tour/TourScene.js';
import { takeComplaints } from '../testing/dom.js';
import { TourSceneShot } from './LoginConcepts.js';

test.each([false, true])('the sign-in and onboarding mist paints once (reduced motion: %s)', async (reducedMotion) => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')!;
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { ...width, get: () => 640 });
  const frames: FrameRequestCallback[] = [];
  const originalFrame = globalThis.requestAnimationFrame;
  const originalMotion = globalThis.matchMedia;
  globalThis.requestAnimationFrame = (callback) => frames.push(callback);
  globalThis.matchMedia = () => ({ matches: reducedMotion }) as MediaQueryList;
  const noop = (): void => {};
  const calls = { draws: 0, releases: 0 };
  const gl = new Proxy({}, {
    get: (_target, key) => {
      if (key === 'drawArrays') return () => { calls.draws += 1; };
      if (key === 'getExtension') return () => ({ loseContext: () => { calls.releases += 1; } });
      return typeof key === 'string' && key === key.toUpperCase() ? 0 : noop;
    },
  });
  const getContext = function (this: HTMLCanvasElement, id: string) {
    return id === 'webgl' && this.classList.contains('mist') ? gl : null;
  } as HTMLCanvasElement['getContext'];
  const context = spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(getContext);
  try {
    await act(async () => { root.render(<TourSceneShot />); });
    expect(calls.draws).toBe(0);
    await act(async () => { container.querySelector('canvas.bdp')!.setAttribute('data-ready', ''); });
    expect(calls.draws).toBe(1);
    await act(async () => { for (const callback of frames.splice(0)) callback(performance.now()); });
    expect(calls.draws).toBe(1);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    context.mockRestore();
    globalThis.matchMedia = originalMotion;
    globalThis.requestAnimationFrame = originalFrame;
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', width);
  }
  expect(calls.releases).toBe(1);
  expect(takeComplaints()).toEqual([]);
});

test('retained login illustration styles cannot match the normal tour after sign-in', async () => {
  const originalObserver = globalThis.ResizeObserver;
  const originalAnimationFrame = globalThis.requestAnimationFrame;
  const originalCancelFrame = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  const container = document.createElement('div');
  const tour = document.createElement('div');
  document.body.append(container, tour);
  const root = createRoot(container);
  const tourRoot = createRoot(tour);
  try {
    await act(async () => { root.render(<TourSceneShot />); });
    const style = document.querySelector<HTMLStyleElement>('style[data-href="login-tour-mist-shader"]');
    expect(style).not.toBeNull();
    await act(async () => { root.unmount(); });
    expect(style!.isConnected).toBe(true);
    await act(async () => { tourRoot.render(<TourScene step="canvas" />); });
    const selectors = [...style!.textContent!.matchAll(/([^{}]+)\{[^{}]*\}/g)].map((match) => match[1]!.trim());
    expect(selectors).toHaveLength(3);
    for (const selector of selectors) expect(tour.querySelector(selector) === null).toBe(true);
    tour.className = 'login-tour-shot';
    expect(tour.querySelector(selectors[0]!) !== null).toBe(true);
    expect(tour.querySelector(selectors[1]!) !== null).toBe(true);
  } finally {
    await act(async () => { tourRoot.unmount(); });
    if (container.childNodes.length > 0) await act(async () => { root.unmount(); });
    container.remove();
    tour.remove();
    globalThis.ResizeObserver = originalObserver;
    globalThis.requestAnimationFrame = originalAnimationFrame;
    globalThis.cancelAnimationFrame = originalCancelFrame;
  }
  expect(takeComplaints()).toEqual([]);
});
