import { describe, expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { takeComplaints } from '../testing/dom.js';
import { useTranscriptFollow } from '@studio/chat-ui/testing';

describe('transcript resize measurements', () => {
  it('re-arms follow on send but not when a prompt or reply arrives later', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let height = 900;
    function Transcript({ count }: { count: number }) {
      const follow = useTranscriptFollow(count);
      return <><div ref={(element) => {
        follow.scrollerRef.current = element;
        if (!element) return;
        Object.defineProperties(element, {
          scrollHeight: { configurable: true, get: () => height },
          offsetHeight: { configurable: true, value: 400 },
          clientHeight: { configurable: true, value: 400 },
        });
      }} data-visible={follow.isVisible} data-new={follow.hasNewMessages} />
        <button type="button" onClick={follow.followOnSend}>Send</button></>;
    }
    const render = (count: number) => act(async () => {
      root.render(<Transcript count={count} />);
    });
    try {
      await render(1);
      const scroller = container.firstElementChild as HTMLDivElement;
      const button = container.querySelector('button')!;
      let rearmed = 0;
      scroller.addEventListener('scrollend', () => { rearmed += 1; });
      const readHistory = () => act(async () => {
        scroller.dispatchEvent(new Event('wheel'));
        scroller.scrollTop = 100;
        scroller.dispatchEvent(new Event('scroll'));
      });

      await act(async () => button.click());
      expect(rearmed).toBe(0);

      await readHistory();
      await act(async () => button.click());
      expect(scroller.scrollTop).toBe(500);
      expect(rearmed).toBe(1);
      expect(scroller.dataset['visible']).toBe('false');

      await readHistory();
      height = 1_200;
      await render(2);
      expect(scroller.scrollTop).toBe(100);
      height = 1_500;
      await render(3);
      expect(scroller.scrollTop).toBe(100);
      expect(scroller.dataset['new']).toBe('true');
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it('reads no layout on an unrelated render and measures content growth through ResizeObserver', async () => {
    takeComplaints();
    const original = globalThis.ResizeObserver;
    const observers = new Set<TestObserver>();
    class TestObserver {
      readonly targets = new Set<Element>();
      constructor(readonly callback: ResizeObserverCallback) { observers.add(this); }
      observe(target: Element): void { observers.add(this); this.targets.add(target); }
      unobserve(target: Element): void { this.targets.delete(target); }
      disconnect(): void { observers.delete(this); this.targets.clear(); }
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
      }} data-visible={follow.isVisible}><div key={tick}>{tick}</div></div>;
    }
    try {
      await act(async () => root.render(<Transcript tick={0} />));
      const originalContent = container.firstElementChild!.firstElementChild!;
      reads = 0;
      await act(async () => root.render(<Transcript tick={1} />));
      expect(reads).toBe(0);
      const scroller = container.firstElementChild!;
      scroller.dispatchEvent(new Event('wheel'));
      const content = scroller.firstElementChild!;
      expect([...observers].some((observer) => observer.targets.has(content))).toBe(true);
      const measuring = [...observers].find((observer) => observer.targets.has(content))!;
      expect(measuring.targets.has(originalContent)).toBe(false);
      expect(scroller.getAttribute('data-visible')).toBe('false');
      height = 900;
      await act(async () => {
        for (const observer of observers) observer.callback([], observer as unknown as ResizeObserver);
      });
      expect(reads).toBeGreaterThan(0);
      expect(scroller.getAttribute('data-visible')).toBe('true');
      await act(async () => { content.remove(); });
      expect(measuring.targets.has(content)).toBe(false);
      expect(measuring.targets.has(scroller)).toBe(true);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      globalThis.ResizeObserver = original;
    }
    expect(observers.size).toBe(0);
    expect(takeComplaints()).toEqual([]);
  });
});
