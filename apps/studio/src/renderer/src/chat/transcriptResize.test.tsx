import { describe, expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { takeComplaints } from '../testing/dom.js';
import { useTranscriptFollow } from '@studio/chat-ui/testing';

describe('transcript resize measurements', () => {
  it('reads no layout on an unrelated render and measures content growth through ResizeObserver', async () => {
    takeComplaints();
    const original = globalThis.ResizeObserver;
    const observers = new Set<TestObserver>();
    class TestObserver {
      constructor(readonly callback: ResizeObserverCallback) { observers.add(this); }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void { observers.delete(this); }
    }
    globalThis.ResizeObserver = TestObserver as unknown as typeof ResizeObserver;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let reads = 0;
    let height = 600;
    function Transcript({ tick }: { tick: number }) {
      const follow = useTranscriptFollow(1);
      return <div ref={(element) => {
        follow.scrollerRef.current = element;
        if (element === null) return;
        Object.defineProperties(element, {
          scrollHeight: { configurable: true, get: () => { reads += 1; return height; } },
          offsetHeight: { configurable: true, get: () => { reads += 1; return 400; } },
          clientHeight: { configurable: true, get: () => 400 },
        });
      }}><div>{tick}</div></div>;
    }
    try {
      await act(async () => root.render(<Transcript tick={0} />));
      reads = 0;
      await act(async () => root.render(<Transcript tick={1} />));
      expect(reads).toBe(0);
      height = 900;
      await act(async () => {
        for (const observer of observers) observer.callback([], observer as unknown as ResizeObserver);
      });
      expect(reads).toBeGreaterThan(0);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      globalThis.ResizeObserver = original;
    }
    expect(observers.size).toBe(0);
    expect(takeComplaints()).toEqual([]);
  });
});
