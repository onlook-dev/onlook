import '../testing/dom.js';
import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import * as React from 'react';
import { useStickyUserMessage } from '@studio/chat-ui/testing';

let resize: ResizeObserverCallback;
let mutate: MutationCallback;
let observed: Set<Element>;
let frames: Map<number, FrameRequestCallback>;
let cleanup: (() => void) | undefined;
let restore: () => void;
let mutationOptions: MutationObserverInit | undefined;
let scrollerElement: HTMLElement | undefined;

beforeEach(() => {
  observed = new Set();
  frames = new Map();
  mutationOptions = undefined;
  const originals = {
    ResizeObserver: globalThis.ResizeObserver,
    MutationObserver: globalThis.MutationObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  };
  globalThis.ResizeObserver = class {
    constructor(callback: ResizeObserverCallback) { resize = callback; }
    observe(target: Element) { observed.add(target); }
    unobserve(target: Element) { observed.delete(target); }
    disconnect() { observed.clear(); }
  } as unknown as typeof ResizeObserver;
  globalThis.MutationObserver = class {
    constructor(callback: MutationCallback) { mutate = callback; }
    observe(_target: Node, options: MutationObserverInit) { mutationOptions = options; }
    disconnect() {}
  } as unknown as typeof MutationObserver;
  let nextFrame = 0;
  globalThis.requestAnimationFrame = callback => { frames.set(++nextFrame, callback); return nextFrame; };
  globalThis.cancelAnimationFrame = frame => { frames.delete(frame); };
  restore = () => { Object.assign(globalThis, originals); };
});

afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  scrollerElement?.remove();
  scrollerElement = undefined;
  restore();
});

function fixture(firstRow = '<div data-role="user"></div>', railHidden = false) {
  const scroller = document.createElement('div');
  scrollerElement = scroller;
  document.body.appendChild(scroller);
  scroller.innerHTML = `<div><div data-testid="chat-transcript"><div>${firstRow}<div data-role="user"></div><div data-role="user"></div></div></div></div>`;
  const inner = scroller.querySelector('[data-testid="chat-transcript"]')!.firstElementChild! as HTMLElement;
  Object.defineProperties(inner, {
    offsetParent: { get: () => scroller },
    offsetTop: { get: () => 0 },
    clientTop: { get: () => 0 },
  });
  // `display: none` on the rail keeps the subtree mounted and answers every geometry read with 0 (ONL-3802).
  let collapsed = railHidden;
  Object.defineProperties(scroller, {
    offsetWidth: { get: () => (collapsed ? 0 : 320) },
    offsetHeight: { get: () => (collapsed ? 0 : 640) },
  });
  const rows = [...inner.children] as HTMLElement[];
  const tops = [0, 200, 400];
  const reads = [0, 0, 0];
  let onRead = (): void => {};
  for (const [index, row] of rows.entries()) {
    const anchor = document.createElement('div');
    row.before(anchor);
    Object.defineProperties(anchor, {
      offsetParent: { get: () => scroller },
      offsetHeight: { get: () => 0 },
      offsetTop: { get: () => { onRead(); reads[index]!++; return collapsed ? 0 : tops[index]!; } },
    });
    Object.defineProperties(row, {
      offsetParent: { get: () => scroller },
      offsetHeight: { get: () => (collapsed ? 0 : 32) },
      offsetTop: { get: () => {
        onRead();
        reads[index]!++;
        if (collapsed) return 0;
        return row.style.position === 'sticky' ? scroller.scrollTop + 8 : tops[index]! + (parseFloat(row.style.top) || 0);
      } },
    });
  }
  scroller.scrollTop = collapsed ? 0 : 260;
  const effect = spyOn(React, 'useEffect').mockImplementation(callback => { cleanup = callback() as () => void; });
  try { useStickyUserMessage({ current: scroller }); }
  finally { effect.mockRestore(); }
  const scroll = (top: number) => {
    scroller.scrollTop = top;
    scroller.dispatchEvent(new Event('scroll'));
    for (const [frame, callback] of [...frames]) {
      frames.delete(frame);
      callback(0);
    }
  };
  /** A hidden box reads back a scroll offset of 0; showing takes the offset it comes back at. */
  const showRail = (shown: boolean, at = scroller.scrollTop) => {
    collapsed = !shown;
    scroller.scrollTop = shown ? at : 0;
    resize([{ target: scroller, contentRect: { width: shown ? 320 : 0 } }] as unknown as ResizeObserverEntry[], {} as ResizeObserver);
  };
  return { scroller, inner, rows, tops, reads, scroll, showRail, beforeRead: (callback: () => void) => { onRead = callback; } };
}

it('measures every row before changing any pin style, even after earlier content resizes', () => {
  const { rows, tops, beforeRead } = fixture();
  const styles = rows.map(row => row.getAttribute('style'));
  beforeRead(() => { expect(rows.map(row => row.getAttribute('style'))).toEqual(styles); });
  tops[1] = 220;
  resize([{ target: rows[0] }] as unknown as ResizeObserverEntry[], {} as ResizeObserver);
  expect(rows[1]!.style.top).toBe('8px');
});

it('wakes on an attribute that moves a row, and not on the pin it writes itself', () => {
  const { rows, reads } = fixture();
  // Without a filter every attribute woke the observer; `data-stuck` must stay outside it, or each pin write would wake its own pass.
  expect(mutationOptions?.attributeFilter).toBeDefined();
  expect(mutationOptions?.attributeFilter).not.toContain('data-stuck');
  reads.fill(0);
  mutate([{ type: 'attributes', attributeName: 'style', target: rows[1] }] as unknown as MutationRecord[], {} as MutationObserver);
  for (const [frame, callback] of [...frames]) { frames.delete(frame); callback(0); }
  expect(reads).toEqual([0, 0, 0]);
  mutate([{ type: 'attributes', attributeName: 'class', target: rows[2] }] as unknown as MutationRecord[], {} as MutationObserver);
  for (const [frame, callback] of [...frames]) { frames.delete(frame); callback(0); }
  expect(reads.some(count => count > 0)).toBe(true);
});

it('scrolls within the current pin without releasing and remeasuring the pinned row', () => {
  const { rows, reads, scroll } = fixture();
  expect(rows[1]!.hasAttribute('data-stuck')).toBe(true);
  reads.fill(0);
  scroll(280);
  expect(rows[1]!.style.position).toBe('sticky');
  expect(rows[1]!.style.top).toBe('8px');
  expect(reads[1]).toBe(0);
  scroll(440);
  expect(rows[2]!.hasAttribute('data-stuck')).toBe(true);
  expect(rows[1]!.hasAttribute('data-stuck')).toBe(false);
});

it('writes no pin while the rail is collapsed, and resumes on the measurements it gets back (ONL-3802)', () => {
  const { inner, rows, showRail } = fixture();
  expect(rows[1]!.hasAttribute('data-stuck')).toBe(true);
  const pinned = rows.map(row => row.getAttribute('style'));

  showRail(false);
  // Every read answers 0 while the rail is hidden, and a pass on those zeros pins the last unanswered prompt behind an opaque scrim.
  expect(rows.map(row => row.getAttribute('style'))).toEqual(pinned);
  expect(rows[2]!.style.getPropertyValue('--stuck')).toBe('');

  // A reply arriving while the rail is hidden schedules a pass of its own, on the same unmeasurable box.
  mutate([{ type: 'childList', target: inner }] as unknown as MutationRecord[], {} as MutationObserver);
  for (const [frame, callback] of [...frames]) { frames.delete(frame); callback(0); }
  expect(rows.map(row => row.getAttribute('style'))).toEqual(pinned);

  showRail(true, 260);
  expect(rows[1]!.hasAttribute('data-stuck')).toBe(true);
  expect(rows[1]!.style.top).toBe('8px');
});

it('pins from the box it is given when the rail was already collapsed at mount (ONL-3802)', () => {
  const { rows, showRail } = fixture('<div data-role="user"></div>', true);
  expect(rows.every(row => row.getAttribute('style') === null)).toBe(true);

  showRail(true, 260);
  expect(rows[1]!.hasAttribute('data-stuck')).toBe(true);
  expect(rows[1]!.style.top).toBe('8px');
});

it('pins an import’s running setup row the way it pins a passed prompt (ONL-2961)', () => {
  const { rows, scroll } = fixture('<div data-chat-pin="setup"></div>');
  scroll(100);
  expect(rows[0]!.hasAttribute('data-stuck')).toBe(true);
  scroll(260);
  expect(rows[0]!.hasAttribute('data-stuck')).toBe(false);
  expect(rows[1]!.hasAttribute('data-stuck')).toBe(true);
});

it('observes individual rows so an equal-height redistribution invalidates the pinned offset', () => {
  const { rows, tops, reads } = fixture();
  expect(rows.every(row => observed.has(row))).toBe(true);
  reads.fill(0);
  tops[1] = 320;
  resize([{ target: rows[0] }] as unknown as ResizeObserverEntry[], {} as ResizeObserver);
  expect(reads[1]).toBe(1);
  expect(rows[0]!.hasAttribute('data-stuck')).toBe(true);
  expect(rows[1]!.hasAttribute('data-stuck')).toBe(false);
});

it('observes appended rows and releases removed observations', () => {
  const { inner, rows } = fixture();
  const added = inner.ownerDocument.createElement('div');
  inner.appendChild(added);
  rows[0]!.remove();
  mutate([{ type: 'childList', target: inner }] as unknown as MutationRecord[], {} as MutationObserver);
  expect(observed.has(added)).toBe(true);
  expect(observed.has(rows[0]!)).toBe(false);
});

it('keeps the pinned offset when streaming below it only changes container height', () => {
  const { scroller, rows, reads } = fixture();
  const container = { target: scroller, contentRect: { width: 300 } };
  resize([container] as unknown as ResizeObserverEntry[], {} as ResizeObserver);
  reads.fill(0);
  resize([container, { target: rows[2] }] as unknown as ResizeObserverEntry[], {} as ResizeObserver);
  expect(reads[1]).toBe(0);
  expect(rows[1]!.style.position).toBe('sticky');
  expect(rows[1]!.style.top).toBe('8px');
});

it('remeasures the pinned offset when the container width changes', () => {
  const { scroller, reads } = fixture();
  resize([{ target: scroller, contentRect: { width: 300 } }] as unknown as ResizeObserverEntry[], {} as ResizeObserver);
  reads.fill(0);
  resize([{ target: scroller, contentRect: { width: 280 } }] as unknown as ResizeObserverEntry[], {} as ResizeObserver);
  expect(reads[1]).toBe(1);
});

it('includes flex gap and both margins when remeasuring a sticky row from its preceding sibling', () => {
  const { inner, rows, scroller } = fixture();
  inner.style.rowGap = '64px';
  (rows[1]!.previousElementSibling as HTMLElement).style.marginBlockEnd = '12px';
  rows[1]!.style.marginBlockStart = '4px';
  resize([{ target: scroller, contentRect: { width: 280 } }] as unknown as ResizeObserverEntry[], {} as ResizeObserver);
  expect(rows[0]!.hasAttribute('data-stuck')).toBe(true);
  expect(rows[1]!.hasAttribute('data-stuck')).toBe(false);
});

it('reads a first sticky row from its following sibling without clearing sticky positioning', () => {
  const { inner, rows, scroll, scroller } = fixture();
  rows[0]!.previousElementSibling!.remove();
  inner.style.rowGap = '168px';
  scroll(20);
  const position = rows[0]!.style.position;
  resize([{ target: scroller, contentRect: { width: 280 } }] as unknown as ResizeObserverEntry[], {} as ResizeObserver);
  expect(position).toBe('sticky');
  expect(rows[0]!.style.position).toBe('sticky');
  expect(rows[0]!.style.getPropertyValue('--stuck')).toBe('0.7');
});

it('uses the containing padding and margin when the sticky row has no siblings', () => {
  const { inner, rows, scroll, scroller } = fixture();
  inner.replaceChildren(rows[0]!);
  inner.style.paddingBlockStart = '16px';
  rows[0]!.style.marginBlockStart = '4px';
  scroll(20);
  resize([{ target: scroller, contentRect: { width: 280 } }] as unknown as ResizeObserverEntry[], {} as ResizeObserver);
  expect(rows[0]!.style.position).toBe('sticky');
  expect(rows[0]!.style.getPropertyValue('--stuck')).toBe('0.2');
});

it('updates push-out after a later assistant resizes without remeasuring the pin', () => {
  const { inner, rows, tops, reads, scroll } = fixture();
  const assistant = document.createElement('div');
  rows[2]!.before(assistant);
  mutate([{ type: 'childList', target: inner }] as unknown as MutationRecord[], {} as MutationObserver);
  scroll(260);
  reads.fill(0);
  tops[2] = 300;
  resize([{ target: assistant }] as unknown as ResizeObserverEntry[], {} as ResizeObserver);
  expect(rows[1]!.style.position).toBe('relative');
  expect(rows[1]!.style.top).toBe('60px');
  expect(rows[1]!.style.getPropertyValue('--stuck')).toBe('1');
  expect(reads[1]).toBe(0);
  tops[2] = 430;
  resize([{ target: assistant }] as unknown as ResizeObserverEntry[], {} as ResizeObserver);
  expect(rows[1]!.style.position).toBe('sticky');
  expect(rows[1]!.style.top).toBe('8px');
  expect(reads[1]).toBe(0);
});

it('ignores its own pin styles but invalidates a containing layout style change', () => {
  const { inner, rows, reads, scroll } = fixture();
  reads.fill(0);
  mutate([{ type: 'attributes', target: rows[1], attributeName: 'style' }] as unknown as MutationRecord[], {} as MutationObserver);
  scroll(280);
  expect(reads[1]).toBe(0);
  mutate([{ type: 'attributes', target: inner, attributeName: 'class' }] as unknown as MutationRecord[], {} as MutationObserver);
  scroll(290);
  expect(reads[1]).toBe(1);
});

function withReply() {
  const view = fixture();
  const reply = document.createElement('div');
  reply.setAttribute('data-role', 'assistant');
  view.rows[1]!.after(reply);
  let gap = 8;
  let replyReads = 0;
  Object.defineProperties(reply, {
    offsetParent: { get: () => view.scroller },
    offsetTop: { get: () => { replyReads++; return view.tops[1]! + 32 + gap; } },
  });
  mutate([{ type: 'childList', target: view.inner }] as unknown as MutationRecord[], {} as MutationObserver);
  return { ...view, reply, replyReads: () => replyReads, setGap: (next: number) => { gap = next; } };
}

it('releases a prompt when its reply opening enters view and restores it farther down the reply', () => {
  const { rows, scroll } = withReply();
  scroll(220);
  expect(rows[1]!.hasAttribute('data-stuck')).toBe(false);
  expect(rows[0]!.hasAttribute('data-stuck')).toBe(false);
  scroll(300);
  expect(rows[1]!.hasAttribute('data-stuck')).toBe(true);
  scroll(220);
  expect(rows[1]!.style.position).toBe('');
  expect(rows[1]!.hasAttribute('data-stuck')).toBe(false);
  scroll(300);
  expect(rows[1]!.hasAttribute('data-stuck')).toBe(true);
});

it('mirrors entrance position and scrim on reverse scroll without remeasuring the cached layout', () => {
  const { rows, reads, scroll, replyReads } = withReply();
  scroll(232);
  const measured = replyReads();
  reads.fill(0);
  const snapshots = [];
  for (const top of [232, 233, 242, 252, 272, 300, 272, 252, 242, 233, 232]) {
    scroll(top);
    const row = rows[1]!;
    const progress = Math.min(1, Math.max(0, (top - 232) / 40));
    expect(row.hasAttribute('data-stuck')).toBe(progress > 0);
    expect(Number(row.style.getPropertyValue('--stuck'))).toBe(progress);
    if (progress > 0 && progress < 1) {
      expect(row.style.position).toBe('relative');
      expect(200 - top + Number.parseFloat(row.style.top)).toBe(8 - 40 * (1 - progress));
    }
    snapshots.push(row.getAttribute('style'));
  }
  expect(snapshots.slice(0, 5)).toEqual(snapshots.slice(6).reverse());
  expect(reads[1]).toBe(0);
  expect(replyReads()).toBe(measured);
});

it('measures only one extra reply before writes and none when no prompt is in range', () => {
  const { rows, scroll, replyReads, beforeRead, reply } = withReply();
  scroll(-20);
  const measured = replyReads();
  scroll(-10);
  expect(replyReads()).toBe(measured);
  scroll(220);
  expect(replyReads()).toBe(measured + 1);
  const styles = rows.map(row => row.getAttribute('style'));
  beforeRead(() => { expect(rows.map(row => row.getAttribute('style'))).toEqual(styles); });
  resize([{ target: reply }] as unknown as ResizeObserverEntry[], {} as ResizeObserver);
  expect(replyReads()).toBe(measured + 2);
});

it('keeps suggestion prompts and prompts without a reply on their original pin path', () => {
  const { rows, scroll, replyReads, inner } = withReply();
  rows[1]!.setAttribute('data-origin', 'suggestion');
  mutate([{ type: 'childList', target: inner }] as unknown as MutationRecord[], {} as MutationObserver);
  const measured = replyReads();
  scroll(220);
  expect(rows[1]!.style.position).toBe('sticky');
  expect(rows[1]!.style.top).toBe('8px');
  expect(replyReads()).toBe(measured);
  scroll(440);
  expect(rows[2]!.style.position).toBe('sticky');
  expect(rows[2]!.style.top).toBe('8px');
});

it('remeasures a pin held mid-entrance across a collapse (ONL-3802)', () => {
  const { rows, scroll, showRail } = withReply();
  scroll(252);
  expect(rows[1]!.style.position).toBe('relative');
  const entering = rows[1]!.getAttribute('style');

  showRail(false);
  expect(rows[1]!.getAttribute('style')).toBe(entering);

  showRail(true, 300);
  expect(rows[1]!.style.position).toBe('sticky');
  expect(rows[1]!.style.top).toBe('8px');
  expect(rows[1]!.style.getPropertyValue('--stuck')).toBe('1');
});

it('rechecks the opening when the reply moves without scrolling', () => {
  const { rows, scroll, reply, setGap } = withReply();
  scroll(300);
  expect(rows[1]!.hasAttribute('data-stuck')).toBe(true);
  setGap(100);
  resize([{ target: reply }] as unknown as ResizeObserverEntry[], {} as ResizeObserver);
  expect(rows[1]!.hasAttribute('data-stuck')).toBe(false);
});

it('cancels a pending scroll measurement when the hook unmounts', () => {
  const { scroller, rows } = withReply();
  scroller.dispatchEvent(new Event('scroll'));
  expect(frames.size).toBe(1);
  cleanup?.();
  cleanup = undefined;
  expect(frames.size).toBe(0);
  expect(rows.every(row => !row.hasAttribute('data-stuck'))).toBe(true);
  scroller.dispatchEvent(new Event('scroll'));
  expect(frames.size).toBe(0);
});

it('consumes the pending scroll frame before measuring a resize', () => {
  const { scroller, rows } = withReply();
  scroller.scrollTop = 300;
  scroller.dispatchEvent(new Event('scroll'));
  expect(frames.size).toBe(1);
  resize([{ target: scroller, contentRect: { width: 300 } }] as unknown as ResizeObserverEntry[], {} as ResizeObserver);
  expect(frames.size).toBe(0);
  expect(rows[1]!.hasAttribute('data-stuck')).toBe(true);
});

it('ignores a canceled callback after a resize has scheduled a newer pass', () => {
  const { scroller, reads } = withReply();
  scroller.dispatchEvent(new Event('scroll'));
  const stale = [...frames.values()][0]!;
  resize([{ target: scroller, contentRect: { width: 300 } }] as unknown as ResizeObserverEntry[], {} as ResizeObserver);
  scroller.dispatchEvent(new Event('scroll'));
  const current = [...frames.keys()][0]!;
  reads.fill(0);
  stale(0);
  expect(reads).toEqual([0, 0, 0]);
  expect(frames.has(current)).toBe(true);
});

it('ignores a queued callback after its effect owner is disposed', () => {
  const { scroller, rows, reads } = withReply();
  scroller.dispatchEvent(new Event('scroll'));
  const stale = [...frames.values()][0]!;
  cleanup?.();
  cleanup = undefined;
  reads.fill(0);
  stale(0);
  expect(reads).toEqual([0, 0, 0]);
  expect(rows.every(row => !row.hasAttribute('data-stuck'))).toBe(true);
});
