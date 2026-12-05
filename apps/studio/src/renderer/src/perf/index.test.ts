import { expect, test } from 'bun:test';
import type { RendererTelemetryEvent } from '@studio/events';
import { useAgentStore } from '../agent/store.js';
import { initPerfTelemetry, notePanEnd, notePanMove, notePanStart } from './index.js';

test('attributes typing and slow key/pointer inputs before observer delivery and delayed reporting (ONL-2407)', async () => {
  const originals = new Map<string, PropertyDescriptor | undefined>();
  const originalState = useAgentStore.getState();
  const listeners = new Map<string, (event: { type: string; target: unknown; timeStamp: number }) => void>();
  const reports: RendererTelemetryEvent[] = [];
  const delayed: Array<() => void> = [];
  let flush: (() => void) | undefined;
  let observe: ((list: PerformanceObserverEntryList) => void) | undefined;
  let onHide: (() => void) | undefined;
  let disconnected = 0;
  let buffered: PerformanceEntry[] = [];
  const windowListeners = new Map<string, (event: Event) => void>();
  const replace = (name: string, value: unknown): void => {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  };
  class Target {
    constructor(private readonly surface: string) {}
    closest(): this { return this; }
    getAttribute(): string { return this.surface; }
  }
  class Observer {
    static supportedEntryTypes = ['event'];
    constructor(callback: (list: PerformanceObserverEntryList) => void) { observe = callback; }
    observe(): void {}
    takeRecords(): PerformanceEntry[] { const entries = buffered; buffered = []; return entries; }
    disconnect(): void { disconnected += 1; }
  }
  try {
    replace('Element', Target);
    replace('PerformanceObserver', Observer);
    replace('document', {
      addEventListener: (name: string, listener: (event: { type: string; target: unknown; timeStamp: number }) => void) => listeners.set(name, listener),
      removeEventListener: (name: string) => listeners.delete(name),
    });
    replace('window', {
      studio: {
        telemetryConfig: async () => ({ enabled: true }),
        telemetryEvent: (event: RendererTelemetryEvent) => reports.push(event),
      },
      addEventListener: (name: string, listener: (event: Event) => void) => {
        if (name === 'pagehide') onHide = () => listener({ type: name } as Event);
        else windowListeners.set(name, listener);
      },
      removeEventListener: (name: string) => windowListeners.delete(name),
    });
    replace('setTimeout', (callback: () => void) => { delayed.push(callback); return delayed.length; });
    replace('setInterval', (callback: () => void) => { flush = callback; return 1; });
    await initPerfTelemetry({
      agentBusy: () => useAgentStore.getState().isStreaming,
      otherTabAgentBusy: () => useAgentStore.getState().otherTabAgentBusy,
    });

    const input = (type: string, timeStamp: number, surface: string, busy: boolean): void => {
      useAgentStore.setState({ isStreaming: false, otherTabAgentBusy: busy });
      listeners.get(type)!({ type, timeStamp, target: new Target(surface) });
    };
    const deliver = (interactionId: number, startTime: number, name: string, surface: string, duration = 240): void => {
      const entries = [{ interactionId, startTime, name, target: new Target(surface), duration, processingStart: startTime + 10, processingEnd: startTime + 20 }];
      observe!({ getEntries: () => entries } as unknown as PerformanceObserverEntryList);
    };
    input('keydown', 100, 'chat_panel', true);
    input('keydown', 400, 'inline_chat', false);
    input('pointerdown', 700, 'canvas', true);
    input('pointerdown', 1000, 'canvas', false);
    useAgentStore.setState({ otherTabAgentBusy: false });
    deliver(1, 100, 'keydown', 'chat_panel');
    deliver(3, 700, 'pointerdown', 'canvas', 40);
    useAgentStore.setState({ otherTabAgentBusy: true });
    deliver(2, 400, 'keydown', 'inline_chat');
    deliver(4, 1000, 'pointerdown', 'other');
    input('pointerup', 740, 'canvas', false);
    deliver(3, 740, 'pointerup', 'canvas', 300);
    useAgentStore.setState({ otherTabAgentBusy: false });
    for (const report of delayed) report();
    const slow = reports.filter((event) => event.event === 'slow_interaction');
    expect(slow.map((event) => [event.properties.input, event.properties.other_tab_agent_busy])).toEqual([
      ['key', true], ['key', false], ['pointer', false], ['pointer', true],
    ]);
    expect(slow[2]?.properties.surface).toBe('canvas');
    flush!();
    for (const [index, surface] of ['tab', 'projects-nav', 'project-card', 'top-bar', '/fixture/private'].entries()) {
      const stamp = 10_000 + index * 500;
      input('pointerdown', stamp, surface, false);
      deliver(100 + index, stamp, 'pointerdown', 'other');
    }
    for (const report of delayed) report();
    expect(reports.filter(event => event.event === 'slow_interaction').slice(-5).map(event => event.properties.surface))
      .toEqual(['tab', 'projects-nav', 'project-card', 'top-bar', 'other']);
    for (const event of slow) {
      expect(event.properties).not.toHaveProperty('top_script');
      expect(event.properties).not.toHaveProperty('top_script_ms');
    }
    flush!();
    const typing = reports.find((event) => event.event === 'chat_typing_measured');
    expect(typing?.properties).toMatchObject({
      busy_keystrokes: 0,
      idle_keystrokes: 2,
      other_tab_busy_keystrokes: 1,
      other_tab_busy_over_100: 1,
    });
    input('keydown', 2_000, 'chat_panel', false);
    useAgentStore.setState({ isStreaming: true, otherTabAgentBusy: true });
    deliver(20, 2_020, 'pointerup', 'chat_panel', 300);
    deliver(21, 2_030, 'keydown', 'chat_panel', 300);
    deliver(22, 2_040, 'keydown', 'inline_chat', 300);
    deliver(23, 2_000, 'keydown', 'chat_panel', 300);
    deliver(23, 2_050, 'keyup', 'chat_panel', 400);
    flush!();
    const matched = reports.filter((event) => event.event === 'chat_typing_measured').at(-1);
    expect(matched?.properties).toMatchObject({
      chat_panel_keystrokes: 1, busy_keystrokes: 0, busy_over_100: 0,
      idle_keystrokes: 1, idle_over_100: 1, other_tab_busy_over_100: 0,
    });
    input('keydown', 3_000, 'inline_chat', false);
    flush!();
    input('keydown', 4_000, 'chat_panel', false);
    useAgentStore.setState({ isStreaming: true });
    deliver(30, 3_000, 'keydown', 'inline_chat', 500);
    deliver(23, 2_050, 'keyup', 'chat_panel', 500);
    flush!();
    const boundary = reports.filter((event) => event.event === 'chat_typing_measured').at(-1);
    expect(boundary?.properties).toMatchObject({ busy_keystrokes: 0, busy_over_100: 0, idle_over_100: 0, inline_chat_gte_500: 0 });
    useAgentStore.setState({ isStreaming: true, otherTabAgentBusy: true });
    listeners.get('keydown')!({ type: 'keydown', timeStamp: 5_000, target: new Target('chat_panel') });
    const composing = { type: 'keydown', timeStamp: 5_100, target: new Target('chat_panel'), isComposing: true };
    listeners.get('keydown')!(composing);
    deliver(51, 5_100, 'keydown', 'chat_panel', 600);
    buffered = [{ interactionId: 50, startTime: 5_000, name: 'keydown', target: new Target('chat_panel'), duration: 300, processingStart: 5_010, processingEnd: 5_020 }] as unknown as PerformanceEntry[];
    useAgentStore.setState({ isStreaming: false, otherTabAgentBusy: false });
    flush!();
    const drained = reports.filter((event) => event.event === 'chat_typing_measured').at(-1);
    expect(drained?.properties).toMatchObject({ busy_keystrokes: 1, busy_over_100: 1, other_tab_busy_keystrokes: 1, other_tab_busy_over_100: 1, chat_panel_max_ms: 300 });
    for (const report of reports) {
      if (report.event !== 'chat_typing_measured') continue;
      expect(report.properties.busy_over_100).toBeLessThanOrEqual(report.properties.busy_keystrokes);
      expect(report.properties.idle_over_100).toBeLessThanOrEqual(report.properties.idle_keystrokes);
      expect(report.properties.other_tab_busy_over_100).toBeLessThanOrEqual(report.properties.other_tab_busy_keystrokes);
    }
    let at = 1_000;
    let animation: ((at: number) => void) | undefined;
    replace('performance', { now: () => at });
    replace('requestAnimationFrame', (callback: (at: number) => void) => { animation = callback; return 1; });
    replace('cancelAnimationFrame', () => { animation = undefined; });
    const scroll = {};
    const pinch = {};
    notePanStart('wheel', 2, scroll);
    for (const next of [1_000, 1_016, 1_032]) { at = next; notePanMove(scroll); animation!(at); }
    at = 1_064;
    notePanStart('pinch', 2, pinch);
    for (const next of [1_064, 1_114]) { at = next; notePanMove(pinch); animation!(at); }
    notePanEnd(scroll);
    at = 1_164;
    const lastPinchTick = {};
    notePanMove(lastPinchTick);
    animation!(at);
    notePanEnd(lastPinchTick);
    flush!();
    const navigation = reports.find((event) => event.event === 'canvas_pan_measured');
    expect(navigation?.properties).toMatchObject({ wheel_gestures: 1, pinch_gestures: 1, pan_intervals: 2, zoom_intervals: 2, zoom_p95_interval_ms: 50, p50_interval_ms: 16, p99_interval_ms: 50 });
    const firstDown = { type: 'mousedown' };
    at = 1_200;
    notePanStart('drag', 2, firstDown);
    for (const next of [1_200, 1_216]) { at = next; notePanMove({ type: 'mousemove' }); animation!(at); }
    const firstUp = { type: 'mouseup' };
    windowListeners.get('mouseup')!(firstUp as Event);
    at = 1_240;
    notePanStart('drag', 2, { type: 'mousedown' });
    notePanEnd(firstUp);
    for (const next of [1_240, 1_256, 1_272]) { at = next; notePanMove({ type: 'mousemove' }); animation!(at); }
    const secondUp = { type: 'mouseup' };
    windowListeners.get('mouseup')!(secondUp as Event);
    notePanEnd(secondUp);
    flush!();
    const drags = reports.filter((event) => event.event === 'canvas_pan_measured').at(-1);
    expect(drags?.properties).toMatchObject({ drag_gestures: 2, pan_intervals: 3, pan_p95_interval_ms: 16 });
    useAgentStore.setState({ isStreaming: true, otherTabAgentBusy: true });
    const lateInput = listeners.get('keydown')!;
    lateInput({ type: 'keydown', timeStamp: 6_000, target: new Target('chat_panel') });
    buffered = [{ interactionId: 60, startTime: 6_000, name: 'keydown', duration: 300, processingStart: 6_010, processingEnd: 6_020 }] as unknown as PerformanceEntry[];
    useAgentStore.setState({ isStreaming: false, otherTabAgentBusy: false });
    onHide!();
    const finalTyping = reports.filter((event) => event.event === 'chat_typing_measured').at(-1);
    expect(finalTyping?.properties).toMatchObject({ busy_keystrokes: 1, busy_over_100: 1, chat_panel_max_ms: 300, other_tab_busy_keystrokes: 1, other_tab_busy_over_100: 1 });
    const finalCount = reports.length;
    lateInput({ type: 'keydown', timeStamp: 7_000, target: new Target('chat_panel') });
    deliver(70, 7_000, 'keydown', 'chat_panel', 500);
    for (const report of delayed) report();
    expect(reports).toHaveLength(finalCount);
    expect(disconnected).toBe(1);
    expect(listeners.size).toBe(0);
    expect(animation).toBeUndefined();
    expect(windowListeners.size).toBe(0);
  } finally {
    useAgentStore.setState(originalState);
    for (const [name, descriptor] of originals) {
      if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
      else Object.defineProperty(globalThis, name, descriptor);
    }
  }
});
