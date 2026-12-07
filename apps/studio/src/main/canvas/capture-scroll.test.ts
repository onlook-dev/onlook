import { describe, expect, it } from 'bun:test';
import { runInNewContext } from 'node:vm';
import { restoreCaptureScroll, saveCaptureScroll } from './capture-scroll.js';

function scrollElement(left: number, top: number) {
  return {
    scrollLeft: left, scrollTop: top, scrollHeight: 1000, clientHeight: 100,
    scrollWidth: 1000, clientWidth: 100, isConnected: true,
    scrollTo({ left, top, behavior }: { left: number; top: number; behavior: string }) {
      expect(behavior).toBe('instant');
      this.scrollLeft = left;
      this.scrollTop = top;
    },
  };
}

describe('capture scroll snapshot', () => {
  it('restores both axes, zero and nonzero nested positions, and open shadow roots', () => {
    const nested = scrollElement(0, 0);
    const shadow = scrollElement(23, 42);
    const host = { shadowRoot: { querySelectorAll: () => [shadow] } };
    const page = {
      scrollX: 12, scrollY: 345,
      document: { querySelectorAll: () => [nested, host] },
      window: { scrollTo: ({ left, top }: { left: number; top: number }) => {
        page.scrollX = left;
        page.scrollY = top;
      } },
    };
    runInNewContext(saveCaptureScroll('capture-one'), page);
    nested.scrollTop = 500;
    shadow.scrollLeft = 200;
    page.scrollY = 900;
    runInNewContext(restoreCaptureScroll('capture-one'), page);
    expect([page.scrollX, page.scrollY, nested.scrollLeft, nested.scrollTop, shadow.scrollLeft, shadow.scrollTop]).toEqual([12, 345, 0, 0, 23, 42]);
    expect('onlookCaptureScroll' in page).toBe(false);
  });

  it('never restores an old document or another operation, or detached containers', () => {
    const detached = scrollElement(0, 50);
    const page = {
      scrollX: 0, scrollY: 0,
      document: { querySelectorAll: () => [detached] },
      window: { scrollTo: () => {} },
    };
    runInNewContext(saveCaptureScroll('current'), page);
    detached.scrollTop = 800;
    runInNewContext(restoreCaptureScroll('stale'), page);
    expect(detached.scrollTop).toBe(800);
    detached.isConnected = false;
    runInNewContext(restoreCaptureScroll('current'), page);
    expect(detached.scrollTop).toBe(800);
    expect(() => runInNewContext(restoreCaptureScroll('current'), {})).not.toThrow();
  });
});
