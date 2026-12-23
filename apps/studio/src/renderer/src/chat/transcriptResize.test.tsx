import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ChatPanel } from '@studio/chat-ui';
import { emptyState, type SessionState } from '@studio/events';
import { takeComplaints } from '../testing/dom.js';
import { useTranscriptFollow } from '@studio/chat-ui/testing';
import { chatStrings } from './chatStrings.js';

/** A browser's order within one frame: scroll events, then animation frames, then resize callbacks. happy-dom lays nothing out, so the heights are ours. */
class Scroller {
  height = 900;
  view = 400;
  top = 0;
  readonly painted: number[] = [];
  #announced = 0;
  #measured = { height: 0, view: 0 };
  #waited = 0;
  #frames = new Map<number, FrameRequestCallback>();
  #observers = new Set<{ callback: ResizeObserverCallback; targets: Set<Element> }>();
  #nextFrame = 1;
  #restore: Array<() => void> = [];

  constructor() {
    const own = <T extends object>(target: T, name: string, descriptor: PropertyDescriptor): void => {
      const was = Object.getOwnPropertyDescriptor(target, name);
      Object.defineProperty(target, name, { configurable: true, ...descriptor });
      this.#restore.push(() => { if (was) Object.defineProperty(target, name, was); else Reflect.deleteProperty(target, name); });
    };
    const only = (read: () => number) => ({ get(this: Element) { return this.classList.contains('chat-transcript-scroller') ? read() : 0; } });
    own(HTMLElement.prototype, 'scrollHeight', only(() => this.height));
    own(HTMLElement.prototype, 'clientHeight', only(() => this.view));
    own(HTMLElement.prototype, 'offsetHeight', only(() => this.view));
    own(HTMLElement.prototype, 'scrollTop', { ...only(() => this.top), set: (value: number) => { this.top = Math.max(0, Math.min(value, this.end)); } });
    own(HTMLElement.prototype, 'offsetParent', { get: () => null });
    own(globalThis, 'requestAnimationFrame', { value: (callback: FrameRequestCallback) => { const id = this.#nextFrame++; this.#frames.set(id, callback); return id; } });
    own(globalThis, 'cancelAnimationFrame', { value: (id: number) => { this.#frames.delete(id); } });
    const now = performance.now.bind(performance);
    own(performance, 'now', { value: () => now() + this.#waited });
    const observers = this.#observers;
    own(globalThis, 'ResizeObserver', { value: class {
      readonly targets = new Set<Element>();
      constructor(readonly callback: ResizeObserverCallback) { observers.add(this); }
      observe(target: Element): void { this.targets.add(target); }
      unobserve(target: Element): void { this.targets.delete(target); }
      disconnect(): void { this.targets.clear(); }
    } });
  }

  get end(): number { return this.height - this.view; }
  get element(): HTMLElement { return document.querySelector<HTMLElement>('.chat-transcript-scroller')!; }

  /** Laid out at these heights, which pulls the view up if it is now past the end. */
  resize(height: number, view = this.view): void {
    this.height = height;
    this.view = view;
    this.top = Math.min(this.top, this.end);
  }

  paint(count = 1): Promise<void> {
    return act(async () => {
      for (let n = 0; n < count; n += 1) {
        if (this.top !== this.#announced) {
          this.#announced = this.top;
          this.element.dispatchEvent(new Event('scroll'));
        }
        const due = [...this.#frames.values()];
        this.#frames.clear();
        for (const callback of due) callback(performance.now());
        const { height, view } = this.#measured;
        this.#measured = { height: this.height, view: this.view };
        if (this.height !== height || this.view !== view) {
          for (const { callback, targets } of this.#observers) {
            const resized = [...targets].filter((target) => target === this.element ? this.view !== view : this.height !== height);
            if (resized.length > 0) callback(resized.map((target) => ({ target, contentRect: { width: 380, height: this.height } }) as unknown as ResizeObserverEntry), {} as ResizeObserver);
          }
        }
        this.painted.push(this.end - this.top);
      }
    });
  }

  wait(ms: number): void { this.#waited += ms; }

  wheel(delta: number): Promise<void> { return this.scroll(delta, new WheelEvent('wheel', { deltaY: delta })); }

  async scroll(delta: number, input: Event): Promise<void> {
    /* A bubbling input starts on the messages, any other on the scroller itself. */
    (input.bubbles ? this.element.querySelector('[data-testid="chat-transcript"]')! : this.element).dispatchEvent(input);
    this.top = Math.max(0, Math.min(this.top + delta, this.end));
    await this.paint();
    await act(async () => { this.element.dispatchEvent(new Event('scrollend')); });
    this.painted.length = 0;
  }

  restore(): void { for (const undo of this.#restore.reverse()) undo(); }
}

describe('the transcript follows its end', () => {
  let scroller: Scroller;
  let container: HTMLElement;
  let root: Root;
  const chat = (replies: number): SessionState => ({
    ...emptyState,
    isStreaming: true,
    items: [
      { kind: 'user', id: 'ask', text: 'Make the header warmer' },
      ...Array.from({ length: replies }, (_, n) => ({ kind: 'assistant-text' as const, id: `reply-${String(n)}`, text: 'Done.', isStreaming: false })),
    ],
  });
  const show = (state: SessionState, draft = '') => act(async () => {
    root.render(<ChatPanel state={state} connection={{ status: 'ok' }} strings={chatStrings('Claude', 'claude', false)} composerValue={draft} onComposerChange={() => {}} onSend={(_text, onSubmitting) => { onSubmitting?.(); }} onInterrupt={() => {}} onRespond={() => {}} onCopy={() => {}} chevronIcon={() => <span />} />);
  });
  const button = () => container.querySelector<HTMLElement>('[data-testid="chat-scroll-button"]')!;

  beforeEach(async () => {
    scroller = new Scroller();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await show(chat(1));
    await scroller.paint(2);
    scroller.painted.length = 0;
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    scroller.restore();
  });

  const HISTORY = {
    'nobody has touched': async () => {},
    'the reader scrolled up in and came back to': async () => {
      await scroller.wheel(-300);
      await scroller.wheel(300);
    },
  };
  for (const [name, before] of Object.entries(HISTORY)) {
    it(`paints no frame away from the end while a reply streams into a chat ${name}`, async () => {
      await before();
      for (let line = 0; line < 12; line += 1) {
        scroller.resize(scroller.height + 24);
        await scroller.paint(4);
      }
      expect(scroller.painted.filter((gap) => gap !== 0)).toEqual([]);
    });

    it(`stays at the end when a finished reply is laid out again in a chat ${name}`, async () => {
      await before();
      scroller.resize(600);
      scroller.resize(960);
      await scroller.paint(4);
      expect(scroller.painted).toEqual([0, 0, 0, 0]);
    });
  }

  it('leaves the reader where they scrolled while a reply streams, and goes to the end when they send', async () => {
    await scroller.wheel(-300);
    for (let line = 0; line < 12; line += 1) {
      scroller.resize(scroller.height + 24);
      await scroller.paint(2);
    }
    await show(chat(2), 'And the footer');
    await scroller.paint(2);
    expect(scroller.top).toBe(200);
    expect(button().dataset['visible']).toBe('true');
    expect(button().querySelector('button')?.getAttribute('aria-label')).toBe('New messages');

    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="chat-send"]')!.click());
    await scroller.paint(2);
    expect(scroller.top).toBe(scroller.end);
    expect(button().dataset['visible']).toBe('false');
  });

  const INPUT = {
    'the wheel': () => new WheelEvent('wheel', { deltaY: -8 }),
    'a finger': () => new Event('touchmove', { bubbles: true }),
    'the scrollbar': () => new Event('pointerdown'),
    'the keyboard': () => new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true }),
  };
  for (const [name, input] of Object.entries(INPUT)) {
    it(`lets a reader scroll up with ${name} while every frame brings another line`, async () => {
      for (let tick = 0; tick < 5; tick += 1) {
        scroller.resize(scroller.height + 24);
        await scroller.scroll(-8, input());
      }
      expect(scroller.top).toBe(460);
    });
  }

  it('keeps following a reader who stops within 10px of the end, and leaves one who stops 30px short', async () => {
    await scroller.wheel(-6);
    scroller.resize(1000);
    await scroller.paint();
    expect(scroller.top).toBe(600);
    await scroller.wheel(-30);
    scroller.resize(1100);
    await scroller.paint();
    expect(scroller.top).toBe(570);
  });

  it('stays at the end when a reply is laid out again a second after the reader last scrolled up', async () => {
    await scroller.wheel(-6);
    scroller.wait(1000);
    scroller.resize(600);
    scroller.resize(960);
    await scroller.paint();
    expect(scroller.top).toBe(scroller.end);
  });

  it('goes to the end when the reader clicks the scroll button', async () => {
    await scroller.wheel(-300);
    expect(button().dataset['visible']).toBe('true');
    await act(async () => button().querySelector('button')!.click());
    await scroller.paint();
    expect(scroller.top).toBe(scroller.end);
    expect(button().dataset['visible']).toBe('false');
  });

  it('stays at the end as the composer changes height, and leaves a reader who scrolled up', async () => {
    scroller.resize(900, 300);
    await scroller.paint(2);
    expect(scroller.top).toBe(600);
    scroller.resize(900, 400);
    scroller.resize(900, 260);
    await scroller.paint(2);
    expect(scroller.top).toBe(640);
    await scroller.wheel(-300);
    scroller.resize(900, 200);
    await scroller.paint();
    expect(scroller.top).toBe(340);
  });
});

describe('transcript resize measurements', () => {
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
      await act(async () => {
        scroller.scrollTop = 120;
        scroller.dispatchEvent(new Event('scroll'));
      });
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
