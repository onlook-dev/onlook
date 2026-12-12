import { describe, expect, it } from 'bun:test';
import type { PresentableWindow, Rect, WindowState } from './bounds.js';

const { chooseBounds, nextWindowState, presentWindow } = await import('./bounds.js');

const LAPTOP = { x: 0, y: 0, width: 1512, height: 944 };
const EXTERNAL = { x: -2560, y: -400, width: 2560, height: 1440 };

describe('chooseBounds', () => {
  it('rejects a rectangle whose display has been unplugged', () => {
    const saved = { x: -2000, y: -200, width: 1100, height: 700 };
    expect(chooseBounds(saved, [LAPTOP, EXTERNAL])).toEqual(saved);
    expect(chooseBounds(saved, [LAPTOP])).toBeUndefined();
  });

  it('keeps a rectangle hanging off an edge while enough remains reachable', () => {
    const saved = { x: 1300, y: 60, width: 1100, height: 700 };
    expect(chooseBounds(saved, [LAPTOP])).toEqual(saved);
  });

  it('rejects a degenerate or non-finite rectangle', () => {
    const nanFromDisk = JSON.parse(JSON.stringify({ x: NaN, y: 0, width: 1100, height: 700 })) as Rect;
    expect(chooseBounds({ x: 0, y: 0, width: 10, height: 10 }, [LAPTOP])).toBeUndefined();
    expect(chooseBounds(nanFromDisk, [LAPTOP])).toBeUndefined();
    expect(chooseBounds(undefined, [LAPTOP])).toBeUndefined();
  });
});

describe('nextWindowState', () => {
  it('keeps the last normal bounds and maximized flag while fullscreen', () => {
    const normal = { x: 120, y: 80, width: 1200, height: 800 };
    const full = { x: 0, y: 0, width: 1512, height: 944 };

    let state: WindowState = nextWindowState({}, { bounds: normal, isMaximized: false, isFullScreen: false });
    expect(state).toEqual({ bounds: normal, isMaximized: false, isFullScreen: false });

    state = nextWindowState(state, { bounds: full, isMaximized: true, isFullScreen: false });
    expect(state).toEqual({ bounds: normal, isMaximized: true, isFullScreen: false });

    state = nextWindowState(state, { bounds: full, isMaximized: false, isFullScreen: true });
    expect(state).toEqual({ bounds: normal, isMaximized: true, isFullScreen: true });

    state = nextWindowState(state, { bounds: normal, isMaximized: false, isFullScreen: false });
    expect(state).toEqual({ bounds: normal, isMaximized: false, isFullScreen: false });
  });
});

describe('presentWindow', () => {
  function recorder(): { calls: string[]; window: PresentableWindow } {
    const calls: string[] = [];
    return {
      calls,
      window: {
        maximize: () => { calls.push('maximize'); },
        show: () => { calls.push('show'); },
        setFullScreen: (flag: boolean) => { calls.push(`fullscreen:${String(flag)}`); },
      },
    };
  }

  it('shows then enters fullscreen when fullscreen was saved', () => {
    const { calls, window } = recorder();
    presentWindow(window, { isMaximized: true, isFullScreen: true });
    expect(calls).toEqual(['show', 'fullscreen:true']);
  });

  it('maximizes before showing when only maximized was saved', () => {
    const { calls, window } = recorder();
    presentWindow(window, { isMaximized: true, isFullScreen: false });
    expect(calls).toEqual(['maximize', 'show']);
  });

  it('just shows for a normal window', () => {
    const { calls, window } = recorder();
    presentWindow(window, {});
    expect(calls).toEqual(['show']);
  });
});
