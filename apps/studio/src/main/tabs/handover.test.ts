import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, jest, mock } from 'bun:test';
import { IPC_SEND, WINDOW_BAR_HEIGHT } from '@studio/events';
import type { TabHealth } from './health.js';
import { CAPTURE_RETRY_MS, TAB_FIRST_PAINT_TIMEOUT_MS, TAB_PAINT_TIMEOUT_MS, TAB_PRESENT_DEADLINE_MS } from './paint.js';
import { fromMainFrame, seatedTabs } from './test-support.js';

/** Two points on a slow renderer's clock: one inside the present deadline, one past it. */
const SLOW_MS = 2_000;
const LATE_MS = 5_000;
/** One point inside the paint timeout, one past it. */
const NEARLY_OVERDUE_MS = TAB_PAINT_TIMEOUT_MS - 1_000;
const AFTER_OVERDUE_MS = TAB_PAINT_TIMEOUT_MS + 5_000;

const WIDTH = 1280;
const TALL = 800;
const SHORT = 700;

const bodyOf = (height: number): Electron.Rectangle => ({ x: 0, y: WINDOW_BAR_HEIGHT, width: WIDTH, height: height - WINDOW_BAR_HEIGHT });

function tabWithView(id: string, contentsId: number) {
  const arrivals: ((image: { isEmpty(): boolean }) => void)[] = [];
  let refusing = false;
  const contents = Object.assign(new EventEmitter(), {
    id: contentsId, ipc: new EventEmitter(), isDestroyed: () => false,
    capturePage: mock(() => refusing
      ? Promise.reject(new Error('Current display surface not available for capture'))
      : new Promise<{ isEmpty(): boolean }>((resolve) => { arrivals.push(resolve); })),
  });
  const view = { webContents: contents, setVisible: mock(), setBounds: mock() };
  const tab = { id, isWorking: false, view, health: undefined as TabHealth | undefined };
  return {
    tab, view, contents,
    captures: (): number => contents.capturePage.mock.calls.length,
    ready: (): void => { contents.ipc.emit(IPC_SEND.uiReady, fromMainFrame(contents)); },
    navigate: (): void => { contents.emit('did-start-navigation', {}, 'about:blank', false, true); },
    /** What the renderer sends two frames after its view is shown again. */
    presented: (): void => { contents.ipc.emit(IPC_SEND.tabPresented, fromMainFrame(contents)); },
    /** Answers one capture, the latest by default; `nth` answers the one asked for at that point instead. */
    draw: async (nth = -1): Promise<void> => {
      arrivals.at(nth)?.({ isEmpty: () => false });
      await Promise.resolve();
    },
    /** What the compositor answers for a view holding no frame. */
    blank: async (): Promise<void> => {
      arrivals.at(-1)?.({ isEmpty: () => true });
      await Promise.resolve();
    },
    /** What a window nothing is drawing for answers, in the words the platform refuses with. */
    refuseCaptures: (): void => { refusing = true; },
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
  /** The press that puts a drawn Tab on screen at once, with one frame asked for behind it. */
  async function drawnTab() {
    const seats = switching();
    await seats.visit(seats.a);
    await seats.visit(seats.home);
    const captures = seats.a.captures();
    const announced = seats.host.broadcastTabs.mock.calls.length;

    seats.host.activate(seats.a.tab.id);

    expect(seats.host.visibleId).toBe(seats.a.tab.id);
    expect(seats.a.captures()).toBe(captures + 1);
    return { ...seats, announced };
  }

  it('goes on screen on the press, with the frame it is asked for behind it', async () => {
    const { host, home, a } = await drawnTab();

    expect(a.view.setVisible).toHaveBeenLastCalledWith(true);
    expect(home.view.setVisible).toHaveBeenLastCalledWith(false);
    expect(a.tab.health).toBeUndefined();

    await a.draw();

    expect(host.visibleId).toBe(a.tab.id);
    expect(a.tab.health).toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('is never reported when a capture answers, however late that frame is', async () => {
    const { host, a } = await drawnTab();

    jest.advanceTimersByTime(NEARLY_OVERDUE_MS);
    expect(a.tab.health).toBeUndefined();

    await a.draw();
    jest.advanceTimersByTime(AFTER_OVERDUE_MS);

    expect(host.visibleId).toBe(a.tab.id);
    expect(a.tab.health).toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('asks again while the frame it is answered with is empty', async () => {
    const { a } = await drawnTab();
    const captures = a.captures();

    await a.blank();
    jest.advanceTimersByTime(CAPTURE_RETRY_MS);

    expect(a.captures()).toBe(captures + 1);
    expect(a.tab.health).toBeUndefined();
  });

  it('stays healthy at the paint timeout when its current-size frame is already drawn', async () => {
    const { host, a } = await drawnTab();

    jest.advanceTimersByTime(TAB_PAINT_TIMEOUT_MS - 1);
    expect(a.tab.health).toBeUndefined();

    jest.advanceTimersByTime(1);

    expect(a.tab.health).toBeUndefined();
    expect(host.visibleId).toBe(a.tab.id);
  });

  it('keeps its drawn frame healthy when its window has no capture surface', async () => {
    const { host, home, a, visit } = switching();
    await visit(a);
    await visit(home);
    // Minimized, or covered by another app: the platform has no surface to answer from.
    a.refuseCaptures();

    host.activate(a.tab.id);
    expect(host.visibleId).toBe(a.tab.id);
    jest.advanceTimersByTime(TAB_PAINT_TIMEOUT_MS);

    expect(a.tab.health).toBeUndefined();
  });

  it('stays healthy when another frame answers past that timeout', async () => {
    const { host, a } = await drawnTab();
    jest.advanceTimersByTime(AFTER_OVERDUE_MS);
    expect(a.tab.health).toBeUndefined();

    await a.draw();

    expect(a.tab.health).toBeUndefined();
    expect(host.visibleId).toBe(a.tab.id);
  });

  it('stays healthy when the renderer reports that it drew instead', async () => {
    const { a } = await drawnTab();
    jest.advanceTimersByTime(AFTER_OVERDUE_MS);
    expect(a.tab.health).toBeUndefined();

    a.presented();

    expect(a.tab.health).toBeUndefined();
  });

  it('is asked once more when a Tab reloaded under the watch mounts, without a false failure', async () => {
    const { a } = await drawnTab();
    jest.advanceTimersByTime(AFTER_OVERDUE_MS);
    expect(a.tab.health).toBeUndefined();

    a.navigate();
    const captures = a.captures();
    a.ready();

    expect(a.captures()).toBe(captures + 1);
    await a.draw();

    expect(a.tab.health).toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('is never reported for a press another press took over from', async () => {
    const { host, home, a } = await drawnTab();

    host.activate(home.tab.id);
    await home.draw();
    jest.advanceTimersByTime(TAB_PAINT_TIMEOUT_MS + TAB_FIRST_PAINT_TIMEOUT_MS);

    expect(host.visibleId).toBe(home.tab.id);
    expect(a.tab.health).toBeUndefined();
    expect(home.tab.health).toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('is not watched when it takes a screen with nothing to hand over from, as before this change', async () => {
    const { host, a, visit } = switching();
    await visit(a);
    // As when the Tab in front of it was closed: the screen it takes is nobody's.
    host.visibleId = undefined;
    const captures = a.captures();

    host.present();

    expect(host.visibleId).toBe(a.tab.id);
    expect(a.captures()).toBe(captures);

    jest.advanceTimersByTime(TAB_PAINT_TIMEOUT_MS + TAB_FIRST_PAINT_TIMEOUT_MS);

    expect(a.tab.health).toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('is let go with the view it was watching, which reports nothing', async () => {
    const { host, a } = await drawnTab();

    host.viewDiscarded(a.tab);
    jest.advanceTimersByTime(TAB_PAINT_TIMEOUT_MS + 1);

    expect(a.tab.health).toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('starts its timeout again when the Tab navigates under it, and the new document ends it', async () => {
    const { a } = await drawnTab();

    jest.advanceTimersByTime(NEARLY_OVERDUE_MS);
    a.navigate();
    jest.advanceTimersByTime(NEARLY_OVERDUE_MS);
    expect(a.tab.health).toBeUndefined();

    a.ready();
    await a.draw();
    jest.advanceTimersByTime(TAB_PAINT_TIMEOUT_MS);

    expect(a.tab.health).toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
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
    cold.presented();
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
    cold.presented();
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

  it('shows a returning cold Tab as soon as its renderer reports and keeps it healthy', async () => {
    const { host, home, cold, visit } = coldTab();
    host.activate(cold.tab.id);
    cold.ready();
    const firstCapture = cold.captures() - 1;
    jest.advanceTimersByTime(TAB_PRESENT_DEADLINE_MS);
    expect(host.visibleId).toBe(cold.tab.id);

    await visit(home);
    jest.advanceTimersByTime(1_000);
    host.activate(cold.tab.id);
    expect(cold.captures()).toBe(firstCapture + 1);
    expect(host.visibleId).toBe(home.tab.id);

    jest.advanceTimersByTime(2_000);
    await cold.draw(firstCapture);
    expect(host.visibleId).toBe(home.tab.id);
    cold.presented();
    expect(host.visibleId).toBe(cold.tab.id);
    expect(cold.tab.health).toBeUndefined();

    jest.advanceTimersByTime(TAB_PRESENT_DEADLINE_MS - 2_000 - 1);
    expect(host.visibleId).toBe(cold.tab.id);
    jest.advanceTimersByTime(1);
    expect(host.visibleId).toBe(cold.tab.id);
    expect(cold.tab.health).toBeUndefined();

    jest.advanceTimersByTime(TAB_PAINT_TIMEOUT_MS - TAB_PRESENT_DEADLINE_MS - 1);
    expect(cold.tab.health).toBeUndefined();
    jest.advanceTimersByTime(1);
    expect(cold.tab.health).toBeUndefined();
    await cold.draw();
    expect(host.visibleId).toBe(cold.tab.id);
    expect(cold.tab.health).toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('keeps the returning Tab deadline and failure time when no capture ever answers', async () => {
    const { host, home, cold, visit } = coldTab();
    host.activate(cold.tab.id);
    cold.ready();
    jest.advanceTimersByTime(TAB_PRESENT_DEADLINE_MS);
    expect(host.visibleId).toBe(cold.tab.id);

    await visit(home);
    jest.advanceTimersByTime(1_000);
    host.activate(cold.tab.id);
    jest.advanceTimersByTime(TAB_PRESENT_DEADLINE_MS - 1);
    expect(host.visibleId).toBe(home.tab.id);
    expect(cold.tab.health).toBeUndefined();
    jest.advanceTimersByTime(1);
    expect(host.visibleId).toBe(cold.tab.id);

    jest.advanceTimersByTime(TAB_PAINT_TIMEOUT_MS - TAB_PRESENT_DEADLINE_MS - 1);
    expect(cold.tab.health).toBeUndefined();
    jest.advanceTimersByTime(1);
    expect(host.visibleId).toBe(cold.tab.id);
    expect(cold.tab.health).toBe('failed');
  });

  it('rejects a returning pre-resize capture and reveals when the cold renderer reports', async () => {
    const { host, home, cold, visit, resizeWindow } = coldTab();
    host.activate(cold.tab.id);
    cold.ready();
    jest.advanceTimersByTime(TAB_PRESENT_DEADLINE_MS);
    await visit(home);
    jest.advanceTimersByTime(1_000);
    host.activate(cold.tab.id);
    const returningCapture = cold.captures() - 1;

    jest.advanceTimersByTime(1_000);
    resizeWindow(SHORT);
    expect(cold.view.setBounds).toHaveBeenLastCalledWith(bodyOf(SHORT));
    expect(cold.captures()).toBeGreaterThan(returningCapture + 1);
    expect(host.visibleId).toBe(home.tab.id);

    jest.advanceTimersByTime(1_000);
    await cold.draw(returningCapture);
    expect(host.visibleId).toBe(home.tab.id);
    jest.advanceTimersByTime(500);
    await cold.draw();
    expect(host.visibleId).toBe(home.tab.id);
    cold.presented();
    expect(host.visibleId).toBe(cold.tab.id);
    expect(cold.tab.health).toBeUndefined();
  });

  it('keeps the deadline and original failure time after a returning hidden resize with no answers', async () => {
    const { host, home, cold, visit, resizeWindow } = coldTab();
    host.activate(cold.tab.id);
    cold.ready();
    jest.advanceTimersByTime(TAB_PRESENT_DEADLINE_MS);
    await visit(home);
    jest.advanceTimersByTime(1_000);
    host.activate(cold.tab.id);
    jest.advanceTimersByTime(1_000);
    const beforeResize = cold.captures();
    resizeWindow(SHORT);
    expect(cold.captures()).toBeGreaterThan(beforeResize);
    jest.advanceTimersByTime(2_999);
    expect(host.visibleId).toBe(home.tab.id);
    jest.advanceTimersByTime(1);
    expect(host.visibleId).toBe(cold.tab.id);
    jest.advanceTimersByTime(10_999);
    expect(cold.tab.health).toBeUndefined();
    jest.advanceTimersByTime(1);
    expect(cold.tab.health).toBe('failed');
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

  it('preserves the failure origin of a repeated presentation without postponing the screen deadline', async () => {
    const { host, a } = await resizedWhileHidden();
    host.activate(a.tab.id);
    jest.advanceTimersByTime(1_000);
    host.present();
    jest.advanceTimersByTime(3_000);
    expect(host.visibleId).toBe(a.tab.id);
    jest.advanceTimersByTime(11_000);
    expect(a.tab.health).toBeUndefined();
    jest.advanceTimersByTime(999);
    expect(a.tab.health).toBeUndefined();
    jest.advanceTimersByTime(1);
    expect(a.tab.health).toBe('failed');
  });

  it('retries a stalled presentation capture on a repeated press', async () => {
    const { host, home, a } = await resizedWhileHidden();
    host.activate(a.tab.id);
    const captures = a.captures();
    jest.advanceTimersByTime(1_000);
    host.activate(a.tab.id);
    expect(a.captures()).toBe(captures + 1);
    expect(host.visibleId).toBe(home.tab.id);
    await a.draw();
    expect(host.visibleId).toBe(a.tab.id);
    expect(a.tab.health).toBeUndefined();
  });

  it('renews the presentation failure clock on navigation without moving handover', async () => {
    const { host, a } = await resizedWhileHidden();
    host.activate(a.tab.id);
    const captures = a.captures();
    jest.advanceTimersByTime(1_000);
    a.navigate();
    a.ready();
    expect(a.captures()).toBe(captures + 1);
    jest.advanceTimersByTime(3_000);
    expect(host.visibleId).toBe(a.tab.id);
    jest.advanceTimersByTime(11_999);
    expect(a.tab.health).toBeUndefined();
    jest.advanceTimersByTime(1);
    expect(a.tab.health).toBe('failed');
  });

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

  it('holds no stale frame against the Tab that was on screen through the resize', async () => {
    const { host, home, a } = await resizedWhileHidden();
    host.activate(a.tab.id);
    await a.draw();
    const captures = home.captures();

    host.activate(home.tab.id);

    expect(host.visibleId).toBe(home.tab.id);
    expect(home.captures()).toBe(captures + 1);

    await home.draw();

    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('a Tab whose view is gone (ONL-3528)', () => {
  it('keeps the outgoing Project until the cold editor reports its rails, despite a non-empty capture', async () => {
    const { host, home, a } = switching();
    host.holdBack(a.tab);
    host.revealWhenPainted(a.tab, a.view);
    host.activate(a.tab.id);
    a.ready();
    expect(a.captures()).toBe(1);
    await a.draw();
    expect(host.visibleId).toBe(home.tab.id);
    expect(home.view.setVisible).not.toHaveBeenCalledWith(false);
    expect(a.contents.ipc.listenerCount(IPC_SEND.tabPresented)).toBe(1);
    jest.advanceTimersByTime(50);
    expect(host.visibleId).toBe(home.tab.id);
    a.presented();
    expect(host.visibleId).toBe(a.tab.id);
    expect(home.view.setVisible.mock.calls.filter(([shown]) => !shown)).toHaveLength(1);
    expect(a.captures()).toBe(1);
    a.presented();
    expect(home.view.setVisible.mock.calls.filter(([shown]) => !shown)).toHaveLength(1);
    expect(jest.getTimerCount()).toBe(0);
    host.activate(home.tab.id);
    await home.draw();
    host.activate(a.tab.id);
    expect(host.visibleId).toBe(a.tab.id);
  });

  it('keeps the selected Tab deadline when its view is replaced mid-wait', () => {
    const { host, home, a } = switching();
    host.activate(a.tab.id);
    jest.advanceTimersByTime(1_000);
    host.viewDiscarded(a.tab);
    const replacement = tabWithView(a.tab.id, 825);
    a.tab.view = replacement.view;
    host.pieces.presentation.viewReplaced(a.tab);
    jest.advanceTimersByTime(TAB_PRESENT_DEADLINE_MS - 1_001);
    expect(host.visibleId).toBe(home.tab.id);
    jest.advanceTimersByTime(1);
    expect(host.visibleId).toBe(a.tab.id);
    expect(replacement.view.setVisible).toHaveBeenCalledWith(true);
    expect(a.tab.health).toBeUndefined();
  });

  it('waits for the view that replaces it to draw, keeping the screen in front of it', async () => {
    const { host, home, a, visit } = switching();
    await visit(a);
    await visit(home);

    host.viewDiscarded(a.tab);
    const replacement = tabWithView(a.tab.id, 825);
    a.tab.view = replacement.view;

    host.activate(a.tab.id);

    expect(host.visibleId).toBe(home.tab.id);
    expect(replacement.captures()).toBe(1);

    await a.draw();
    expect(host.visibleId).toBe(home.tab.id);
    await replacement.draw();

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
