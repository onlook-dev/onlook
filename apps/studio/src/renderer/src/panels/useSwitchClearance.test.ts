import { expect, test } from 'bun:test';
import { observeSwitchClearance, type SwitchClearance } from './useSwitchClearance.js';

test('measures only the mounted switch and window resize and ignores retired observer callbacks', () => {
  const originals = new Map<string, PropertyDescriptor | undefined>();
  const replace = (name: string, value: unknown): void => {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, value });
  };
  const listeners = new Map<string, () => void>();
  const measurements: SwitchClearance[] = [];
  let resized = (): void => {};
  let observed: Element | undefined;
  let disconnected = 0;
  let reads = 0;
  let box = { left: 400, right: 600, width: 200 };
  const element = { getBoundingClientRect: () => { reads += 1; return box; } } as Element;
  try {
    replace('window', {
      innerWidth: 1000,
      addEventListener: (event: string, listener: () => void) => listeners.set(event, listener),
      removeEventListener: (event: string) => listeners.delete(event),
    });
    replace('MutationObserver', class { constructor() { throw new Error('Unrelated mutations must not be observed'); } });
    replace('ResizeObserver', class {
      constructor(callback: () => void) { resized = callback; }
      observe(target: Element): void { observed = target; }
      disconnect(): void { disconnected += 1; }
    });
    const release = observeSwitchClearance(element, (clearance) => measurements.push(clearance));
    expect(observed).toBe(element);
    expect(reads).toBe(1);
    expect(measurements).toEqual([{ left: 388, right: 388 }]);
    box = { left: 390, right: 610, width: 220 };
    resized();
    expect(measurements.at(-1)).toEqual({ left: 378, right: 378 });
    listeners.get('resize')?.();
    expect(reads).toBe(3);
    box = { left: 0, right: 0, width: 0 };
    resized();
    expect(measurements).toHaveLength(3);
    release();
    resized();
    expect(reads).toBe(4);
    expect(disconnected).toBe(1);
    expect(listeners.size).toBe(0);
  } finally {
    for (const [name, descriptor] of originals) {
      if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
      else Object.defineProperty(globalThis, name, descriptor);
    }
  }
});
