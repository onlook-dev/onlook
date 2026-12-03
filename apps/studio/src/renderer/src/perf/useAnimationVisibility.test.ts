import { expect, test } from 'bun:test';
import { observeAnimationVisibility } from './useAnimationVisibility.js';

test('pauses offscreen and hidden motion, resumes without restarting, and releases ownership', () => {
  const descriptors = new Map<string, PropertyDescriptor | undefined>();
  const replace = (name: string, value: unknown): void => {
    descriptors.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, value });
  };
  const listeners = new Map<string, () => void>();
  let intersect = (_entries: { target: HTMLElement; isIntersecting: boolean }[]): void => {};
  const styles = new Map<string, string>();
  let disconnected = 0;
  const element = {
    style: {
      setProperty: (key: string, value: string) => styles.set(key, value),
      removeProperty: (key: string) => styles.delete(key),
    },
  } as unknown as HTMLElement;
  const doc = {
    hidden: false,
    addEventListener: (event: string, callback: () => void) => listeners.set(event, callback),
    removeEventListener: (event: string) => listeners.delete(event),
  };
  try {
    replace('document', doc);
    replace('IntersectionObserver', class {
      constructor(callback: typeof intersect) { intersect = callback; }
      observe(target: HTMLElement): void { expect(target).toBe(element); }
      disconnect(): void { disconnected += 1; }
    });
    const release = observeAnimationVisibility(element);
    const state = (): string | undefined => styles.get('--studio-animation-state');
    expect(state()).toBe('running');
    intersect([{ target: element, isIntersecting: false }]);
    expect(state()).toBe('paused');
    doc.hidden = true;
    intersect([{ target: element, isIntersecting: true }]);
    expect(state()).toBe('paused');
    doc.hidden = false;
    listeners.get('visibilitychange')?.();
    expect(state()).toBe('running');
    const staleVisibility = listeners.get('visibilitychange');
    release();
    expect(disconnected).toBe(1);
    expect(listeners.size).toBe(0);
    expect(state()).toBeUndefined();
    intersect([{ target: element, isIntersecting: false }]);
    staleVisibility?.();
    expect(state()).toBeUndefined();
  } finally {
    for (const [name, descriptor] of descriptors) {
      if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
      else Object.defineProperty(globalThis, name, descriptor);
    }
  }
});
