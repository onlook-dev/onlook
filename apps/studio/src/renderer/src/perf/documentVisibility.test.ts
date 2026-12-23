import { expect, it } from 'bun:test';
import { documentHidden, observeDocumentHidden } from './documentVisibility.js';

function swapDocument(visibilityState: 'visible' | 'hidden') {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const listeners = new Set<() => void>();
  const counts = { added: 0, removed: 0 };
  const fake = {
    visibilityState,
    addEventListener: (event: string, callback: () => void) => {
      expect(event).toBe('visibilitychange');
      counts.added += 1;
      listeners.add(callback);
    },
    removeEventListener: (event: string, callback: () => void) => {
      expect(event).toBe('visibilitychange');
      counts.removed += 1;
      listeners.delete(callback);
    },
  };
  Object.defineProperty(globalThis, 'document', { configurable: true, value: fake });
  return {
    counts,
    show: (next: 'visible' | 'hidden') => {
      fake.visibilityState = next;
      for (const listener of [...listeners]) listener();
    },
    restore: () => {
      if (previous === undefined) Reflect.deleteProperty(globalThis, 'document');
      else Object.defineProperty(globalThis, 'document', previous);
    },
  };
}

it('reads what the document says now, and tells its watchers when that changes', () => {
  const page = swapDocument('hidden');
  try {
    expect(documentHidden()).toBe(true);
    const seen: boolean[] = [];
    const release = observeDocumentHidden(() => seen.push(documentHidden()));
    page.show('visible');
    expect(documentHidden()).toBe(false);
    page.show('hidden');
    expect(seen).toEqual([false, true]);
    release();
    page.show('visible');
    expect(seen).toEqual([false, true]);
  } finally {
    page.restore();
  }
});

it('keeps one listener for however many watchers, and gives it up with the last of them', () => {
  const page = swapDocument('visible');
  try {
    let first = 0;
    let second = 0;
    const releaseFirst = observeDocumentHidden(() => { first += 1; });
    const releaseSecond = observeDocumentHidden(() => { second += 1; });
    expect(page.counts).toEqual({ added: 1, removed: 0 });
    page.show('hidden');
    expect([first, second]).toEqual([1, 1]);
    releaseFirst();
    expect(page.counts).toEqual({ added: 1, removed: 0 });
    page.show('visible');
    expect([first, second]).toEqual([1, 2]);
    releaseSecond();
    expect(page.counts).toEqual({ added: 1, removed: 1 });
    releaseSecond();
    expect(page.counts).toEqual({ added: 1, removed: 1 });
  } finally {
    page.restore();
  }
});
