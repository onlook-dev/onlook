import { expect, test } from 'bun:test';
import { initPerfTelemetry } from './index.js';

test('pagehide cancels pending performance telemetry installation without applying a stale config', async () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const originalObserver = Object.getOwnPropertyDescriptor(globalThis, 'PerformanceObserver');
  const config = Promise.withResolvers<{ enabled: boolean }>();
  let onHide: (() => void) | undefined;
  let reads = 0;
  let observers = 0;
  class Observer {
    static supportedEntryTypes = ['event'];
    constructor() { observers += 1; }
  }
  try {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: {
      studio: { telemetryConfig: () => { reads += 1; return config.promise; } },
      addEventListener: (name: string, listener: () => void) => { if (name === 'pagehide') onHide = listener; },
    } });
    Object.defineProperty(globalThis, 'PerformanceObserver', { configurable: true, value: Observer });
    const installing = initPerfTelemetry();
    await initPerfTelemetry();
    expect(reads).toBe(1);
    expect(onHide).toBeDefined();
    onHide!();
    config.resolve({ enabled: true });
    await installing;
    await initPerfTelemetry();
    expect(reads).toBe(1);
    expect(observers).toBe(0);
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
    if (originalObserver) Object.defineProperty(globalThis, 'PerformanceObserver', originalObserver);
    else Reflect.deleteProperty(globalThis, 'PerformanceObserver');
  }
});
