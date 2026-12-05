import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, jest, mock } from 'bun:test';
import { IPC_SEND, WINDOW_BAR_HEIGHT } from '@studio/events';
import type { TabHealth } from './health.js';
import { TAB_FIRST_PAINT_TIMEOUT_MS, TAB_PAINT_TIMEOUT_MS, TAB_PRESENT_DEADLINE_MS } from './paint.js';
import { fromMainFrame, seatedTabs } from './test-support.js';

/** Two points on a slow renderer's clock: one inside the present deadline, one past it. */
const SLOW_MS = 2_000;
const LATE_MS = 5_000;

const WIDTH = 1280;
const TALL = 800;
const SHORT = 700;

const bodyOf = (height: number): Electron.Rectangle => ({ x: 0, y: WINDOW_BAR_HEIGHT, width: WIDTH, height: height - WINDOW_BAR_HEIGHT });

function tabWithView(id: string, contentsId: number) {
  const arrivals: ((image: { isEmpty(): boolean }) => void)[] = [];
  const contents = Object.assign(new EventEmitter(), {
    id: contentsId, ipc: new EventEmitter(), isDestroyed: () => false,
    capturePage: mock(() => new Promise<{ isEmpty(): boolean }>((resolve) => { arrivals.push(resolve); })),
  });
  const view = { webContents: contents, setVisible: mock(), setBounds: mock() };
  const tab = { id, isWorking: false, view, health: undefined as TabHealth | undefined };
  return {
    tab, view, contents,
    captures: (): number => contents.capturePage.mock.calls.length,
    ready: (): void => { contents.ipc.emit(IPC_SEND.uiReady, fromMainFrame(contents)); },
    /** Answers one capture, the latest by default; `nth` answers the one asked for at that point instead. */
    draw: async (nth = -1): Promise<void> => {
      arrivals.at(nth)?.({ isEmpty: () => false });
      await Promise.resolve();
    },
  };
}

type Pending = ReturnType<typeof tabWithView>;

/** Four Tabs that each hold a renderer whose frames arrive when the suite says so, with Projects on screen. */
function switching() {
  jest.useFakeTimers();
  const home = tabWithView('home', 821);
  const a = tabWithView('a', 822);
  const b = tabWithView('b', 823);
  const c = tabWithView('c', 824);
  const every = [home, a, b, c];
  const children: unknown[] = [];
  let content = { width: WIDTH, height: TALL };
  const host = seatedTabs({
    window: Object.assign(new EventEmitter(), {
      isVisible: () => true, isFocused: () => false, isDestroyed: () => false,
      getContentBounds: () => content,
      contentView: { addChildView: mock(), removeChildView: mock() },
    }),
    tabs: new Map(every.map((pending) => [pending.tab.id, pending.tab])),
    order: every.map((pending) => pending.tab.id),
    activeId: home.tab.id, visibleId: home.tab.id,
    attach: (view: unknown, index?: number) => {
      const previous = children.indexOf(view);
      if (previous !== -1) children.splice(previous, 1);
      children.splice(index ?? children.length, 0, view);
    },
    raiseChrome: mock(), broadcastTabs: mock(), persistWindows: mock(),
    followSettingsRequest: mock(), assign: mock(), expand: mock(), pushSlots: mock(), pushOnScreen: mock(),
    slots: { adopt: mock(), rekey: mock(), forTab: () => ({ showFolder: true }) },
    purposeOf: () => 'project', hasReachedProduct: () => true,
    cooling: { touch: mock() },
    spare: { schedule: mock(), take: mock(() => undefined), peek: mock(() => undefined) },
    warm: (tab: unknown) => tab,
  });
  Object.assign(host.pieces.window, {
    extent: { kind: 'band' },
    chrome: { getBounds: () => ({ x: 0, y: 0, width: content.width, height: WINDOW_BAR_HEIGHT }), setBounds: mock() },
    bodyBounds: bodyOf(TALL),
  });
  /** The press, then the frame it waits for: the switch every assertion below starts from. */
  const visit = async (next: Pending): Promise<void> => {
    host.activate(next.tab.id);
    await next.draw();
    expect(host.visibleId).toBe(next.tab.id);
  };
  return {
    host, home, a, b, c, children, visit,
    resizeWindow: (height: number): void => {
      content = { width: WIDTH, height };
      host.pieces.window.layout();
    },
  };
}

afterEach(() => jest.useRealTimers());

describe('a Tab whose frame is the one it last drew (ONL-3528)', () => {
  it('goes on screen on the press, asking the compositor for nothing', async () => {
    const { host, home, a, visit } = switching();
    await visit(a);
    await visit(home);
    const captures = a.captures();

    host.activate(a.tab.id);

    expect(host.visibleId).toBe(a.tab.id);
    expect(a.view.setVisible).toHaveBeenLastCalledWith(true);
    expect(home.view.setVisible).toHaveBeenLastCalledWith(false);
    expect(a.captures()).toBe(captures);
    expect(a.tab.health).toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('stays on screen and healthy however long the renderer takes afterwards', async () => {
    const { host, home, a, visit } = switching();
    await visit(a);
    await visit(home);

    host.activate(a.tab.id);
    jest.advanceTimersByTime(SLOW_MS);
    expect(host.visibleId).toBe(a.tab.id);
    expect(a.tab.health).toBeUndefined();

    jest.advanceTimersByTime(TAB_PAINT_TIMEOUT_MS + TAB_FIRST_PAINT_TIMEOUT_MS);

    expect(host.visibleId).toBe(a.tab.id);
    expect(a.tab.health).toBeUndefined();
  });
});

describe('a Tab that has never drawn a frame (ONL-3528)', () => {
  function coldTab() {
    const seats = switching();
    const cold = seats.b;
    seats.host.holdBack(cold.tab);
    seats.host.revealWhenPainted(cold.tab, cold.view);
    return { ...seats, cold };
  }

  it('keeps Projects on screen until its first frame arrives', async () => {
    const { host, home, cold } = coldTab();
    host.activate(cold.tab.id);
    cold.ready();

    jest.advanceTimersByTime(SLOW_MS);
    expect(host.visibleId).toBe(home.tab.id);
    expect(cold.view.setVisible).not.toHaveBeenCalledWith(false);
    expect(cold.tab.health).toBeUndefined();

    await cold.draw();

    expect(host.visibleId).toBe(cold.tab.id);
    expect(cold.tab.health).toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('shows the Tab the person picked past the deadline, healthy, and keeps it when the frame lands later', async () => {
    const { host, home, cold } = coldTab();
    host.activate(cold.tab.id);
    cold.ready();

    jest.advanceTimersByTime(TAB_PRESENT_DEADLINE_MS);

    expect(host.visibleId).toBe(cold.tab.id);
    expect(home.view.setVisible).toHaveBeenLastCalledWith(false);
    expect(cold.tab.health).toBeUndefined();

    jest.advanceTimersByTime(LATE_MS - TAB_PRESENT_DEADLINE_MS);
    expect(cold.tab.health).toBeUndefined();
    await cold.draw();

    expect(host.visibleId).toBe(cold.tab.id);
    expect(cold.tab.health).toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('reports it only at its own first-paint timeout, as a Tab held off screen does', () => {
    const { host, cold } = coldTab();
    host.activate(cold.tab.id);
    cold.ready();

    jest.advanceTimersByTime(TAB_FIRST_PAINT_TIMEOUT_MS - 1);
    expect(cold.tab.health).toBeUndefined();

    jest.advanceTimersByTime(1);

    expect(cold.tab.health).toBe('failed');
    expect(host.visibleId).toBe(cold.tab.id);
  });
});

describe('a Tab resized while it was off screen (ONL-3528)', () => {
  async function resizedWhileHidden() {
    const seats = switching();
    await seats.visit(seats.a);
    await seats.visit(seats.home);
    seats.resizeWindow(SHORT);
    return seats;
  }

  it('is sized to the window it comes back to, and waits for a frame at that size', async () => {
    const { host, home, a } = await resizedWhileHidden();
    expect(a.view.setBounds).toHaveBeenLastCalledWith(bodyOf(SHORT));
    const captures = a.captures();

    host.activate(a.tab.id);

    expect(a.captures()).toBe(captures + 1);
    expect(host.visibleId).toBe(home.tab.id);
    jest.advanceTimersByTime(SLOW_MS);
    expect(host.visibleId).toBe(home.tab.id);
    expect(a.tab.health).toBeUndefined();

    await a.draw();

    expect(host.visibleId).toBe(a.tab.id);
    expect(a.tab.health).toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('shows the Tab the person picked past the deadline, and reports it only at its own paint timeout', async () => {
    const { host, a } = await resizedWhileHidden();
    host.activate(a.tab.id);

    jest.advanceTimersByTime(TAB_PRESENT_DEADLINE_MS);
    expect(host.visibleId).toBe(a.tab.id);
    expect(a.tab.health).toBeUndefined();

    jest.advanceTimersByTime(LATE_MS - TAB_PRESENT_DEADLINE_MS);
    expect(a.tab.health).toBeUndefined();

    jest.advanceTimersByTime(TAB_PAINT_TIMEOUT_MS - LATE_MS);

    expect(a.tab.health).toBe('failed');
    expect(host.visibleId).toBe(a.tab.id);
  });

  it('does not take the frame it asked for before the resize', async () => {
    const { host, home, a, resizeWindow } = await resizedWhileHidden();
    host.activate(a.tab.id);
    const asked = a.captures();
    expect(host.visibleId).toBe(home.tab.id);

    resizeWindow(TALL);
    await a.draw(asked - 1);

    expect(host.visibleId).toBe(home.tab.id);
    expect(a.captures()).toBe(asked + 1);
    expect(a.tab.health).toBeUndefined();

    await a.draw();

    expect(host.visibleId).toBe(a.tab.id);
    expect(a.view.setBounds).toHaveBeenLastCalledWith(bodyOf(TALL));
  });

  it('leaves the Tab that was on screen through the resize nothing to wait for', async () => {
    const { host, home, a } = await resizedWhileHidden();
    host.activate(a.tab.id);
    await a.draw();
    const captures = home.captures();

    host.activate(home.tab.id);

    expect(host.visibleId).toBe(home.tab.id);
    expect(home.captures()).toBe(captures);
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('a Tab whose view is gone (ONL-3528)', () => {
  it('waits for the view that replaces it to draw, keeping the screen in front of it', async () => {
    const { host, home, a, visit } = switching();
    await visit(a);
    await visit(home);

    host.viewDiscarded(a.tab);
    const captures = a.captures();

    host.activate(a.tab.id);

    expect(host.visibleId).toBe(home.tab.id);
    expect(a.captures()).toBe(captures + 1);

    await a.draw();

    expect(host.visibleId).toBe(a.tab.id);
    expect(a.tab.health).toBeUndefined();
  });
});

describe('presses in a row (ONL-3528)', () => {
  it('leaves only the Tab picked last on screen, and strands no view off it', async () => {
    const { host, home, a, b, c, children } = switching();

    host.activate(a.tab.id);
    host.activate(b.tab.id);
    host.activate(c.tab.id);

    expect(host.visibleId).toBe(home.tab.id);
    await c.draw();

    expect(host.visibleId).toBe(c.tab.id);
    expect(children.at(-1)).toBe(c.view);
    expect(c.view.setVisible).toHaveBeenLastCalledWith(true);
    for (const stranded of [home, a, b]) expect(stranded.view.setVisible).toHaveBeenLastCalledWith(false);

    host.activate(a.tab.id);
    await a.draw();

    expect(host.visibleId).toBe(a.tab.id);
    expect(a.view.setVisible).toHaveBeenLastCalledWith(true);
    expect(c.view.setVisible).toHaveBeenLastCalledWith(false);
    expect(jest.getTimerCount()).toBe(0);
  });
});
