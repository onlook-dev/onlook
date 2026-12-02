import { describe, expect, it, mock } from 'bun:test';
import type { ModalQuery } from './isModalOpen.js';
import { parseHotkey } from './matchHotkey.js';
import { SHORTCUTS } from './registry.js';
import type { ShortcutEntry } from './types.js';
import { createShortcutDispatcher, shouldFireShortcut } from './useShortcut.js';

const noModal: ModalQuery = { querySelector: () => null };
const withModal: ModalQuery = { querySelector: (selector) => (selector === ':modal' ? {} : null) };

describe('shouldFireShortcut', () => {
  const mode = parseHotkey(SHORTCUTS['canvas.mode-design'].keys);
  const chrome = parseHotkey(SHORTCUTS['ui.toggle-chrome'].keys);

  it('stands down behind a modal and fires again once it closes', () => {
    const event = { key: 'd', target: null };
    const context = { allowRepeat: false, suppressInEditable: true };

    expect(shouldFireShortcut(event, mode, { ...context, doc: withModal })).toBe(false);
    expect(shouldFireShortcut(event, mode, { ...context, doc: noModal })).toBe(true);
  });

  it('stands down behind a modal even where editable focus is not suppressed', () => {
    const event = { key: '.', metaKey: true, target: null };
    const context = { allowRepeat: false, suppressInEditable: false };

    expect(shouldFireShortcut(event, chrome, { ...context, doc: withModal })).toBe(false);
    expect(shouldFireShortcut(event, chrome, { ...context, doc: noModal })).toBe(true);
  });

  it('keeps the earlier bails', () => {
    const context = { allowRepeat: false, suppressInEditable: true, doc: noModal };

    expect(shouldFireShortcut({ key: 'd', repeat: true }, mode, context)).toBe(false);
    expect(shouldFireShortcut({ key: 'd', isComposing: true }, mode, context)).toBe(false);
    expect(shouldFireShortcut({ key: 'x' }, mode, context)).toBe(false);
    expect(
      shouldFireShortcut({ key: 'd', repeat: true }, mode, { ...context, allowRepeat: true }),
    ).toBe(true);
  });

  it('never reaches Escape, which a dialog dismisses through the escape stack', () => {
    const keys = Object.values(SHORTCUTS).map((entry) => parseHotkey(entry.keys).key);
    expect(keys).not.toContain('escape');
  });

  // `isInteractiveTarget` narrows on `instanceof HTMLElement`, which bun's runtime does not define.
  it('still suppresses a caret-bearing target, and only where the entry asks for it', () => {
    class FakeElement {
      tagName = 'TEXTAREA';
      getAttribute = (): string | null => null;
      isContentEditable = false;
      parentElement = null;
    }
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'HTMLElement');
    Object.defineProperty(globalThis, 'HTMLElement', { configurable: true, value: FakeElement });
    try {
      const caret = { key: 'd', target: new FakeElement() as unknown as EventTarget };

      expect(
        shouldFireShortcut(caret, mode, { allowRepeat: false, suppressInEditable: true, doc: noModal }),
      ).toBe(false);
      expect(
        shouldFireShortcut(caret, mode, { allowRepeat: false, suppressInEditable: false, doc: noModal }),
      ).toBe(true);
    } finally {
      if (previous) Object.defineProperty(globalThis, 'HTMLElement', previous);
      else Reflect.deleteProperty(globalThis, 'HTMLElement');
    }
  });
});

function keyboardEvent(init: Partial<KeyboardEvent> = {}): KeyboardEvent {
  return Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), {
    key: 'd',
    ...init,
  }) as KeyboardEvent;
}

function shortcutWindow() {
  type Listener = (event: KeyboardEvent) => void;
  const listeners = new Set<{ listener: Listener; capture: boolean }>();
  const host = {
    addEventListener: mock(
      (_type: 'keydown', listener: Listener, options: { capture: boolean }) => {
        listeners.add({ listener, capture: options.capture });
      },
    ),
    removeEventListener: mock(
      (_type: 'keydown', listener: Listener, options: { capture: boolean }) => {
        for (const registration of listeners) {
          if (registration.listener === listener && registration.capture === options.capture) {
            listeners.delete(registration);
          }
        }
      },
    ),
    reportError: mock((_error: unknown) => {}),
  };
  const dispatchPhase = (event: KeyboardEvent, capture: boolean): void => {
    let immediateStopped = false;
    const previous = Object.getOwnPropertyDescriptor(event, 'stopImmediatePropagation');
    const stopImmediatePropagation = event.stopImmediatePropagation;
    Object.defineProperty(event, 'stopImmediatePropagation', {
      configurable: true,
      writable: true,
      value: () => {
        immediateStopped = true;
        stopImmediatePropagation.call(event);
      },
    });
    try {
      for (const registration of [...listeners]) {
        if (registration.capture !== capture || !listeners.has(registration)) continue;
        registration.listener(event);
        if (immediateStopped) break;
      }
    } finally {
      if (previous) Object.defineProperty(event, 'stopImmediatePropagation', previous);
      else Reflect.deleteProperty(event, 'stopImmediatePropagation');
    }
  };
  return {
    host,
    listeners,
    dispatchPhase,
    dispatch(event: KeyboardEvent, target: () => void = () => {}): void {
      dispatchPhase(event, true);
      if (event.cancelBubble) return;
      target();
      if (!event.cancelBubble) dispatchPhase(event, false);
    },
  };
}

describe('shortcut dispatcher', () => {
  const mode = SHORTCUTS['canvas.mode-design'];

  it('attaches at most one listener per occupied phase and tears each down independently', () => {
    const { host, listeners } = shortcutWindow();
    const dispatcher = createShortcutDispatcher(host, noModal);
    expect(listeners.size).toBe(0);
    const leaveFirst = dispatcher.subscribe(mode, () => {});
    const leaveSecond = dispatcher.subscribe(mode, () => {});
    const leaveCapture = dispatcher.subscribe({ ...mode, capture: true }, () => {});
    expect(host.addEventListener).toHaveBeenCalledTimes(2);
    expect([...listeners].map((registration) => registration.capture)).toEqual([false, true]);

    leaveFirst();
    leaveFirst();
    expect(host.removeEventListener).not.toHaveBeenCalled();
    leaveSecond();
    expect([...listeners].map((registration) => registration.capture)).toEqual([true]);
    leaveCapture();
    expect(listeners.size).toBe(0);
    expect(host.removeEventListener).toHaveBeenCalledTimes(2);

    const leaveRemount = dispatcher.subscribe(mode, () => {});
    expect(listeners.size).toBe(1);
    leaveSecond();
    expect(listeners.size).toBe(1);
    leaveRemount();
    expect(listeners.size).toBe(0);
  });

  it('runs bubble shortcuts after the target and respects propagation stopped at the target', () => {
    const { host, dispatch } = shortcutWindow();
    const dispatcher = createShortcutDispatcher(host, noModal);
    const calls: string[] = [];
    dispatcher.subscribe(mode, () => calls.push('bubble'));
    dispatch(keyboardEvent(), () => calls.push('target'));
    expect(calls).toEqual(['target', 'bubble']);

    calls.length = 0;
    const stopped = keyboardEvent();
    dispatch(stopped, () => {
      calls.push('target');
      stopped.stopPropagation();
    });
    expect(calls).toEqual(['target']);
  });

  it('lets matching capture shortcuts preempt the target and bubble shortcuts', () => {
    const { host, dispatch } = shortcutWindow();
    const dispatcher = createShortcutDispatcher(host, noModal);
    const calls: string[] = [];
    dispatcher.subscribe(mode, () => calls.push('bubble'));
    dispatcher.subscribe({ ...mode, capture: true }, () => calls.push('capture'));
    dispatcher.subscribe({ ...mode, capture: true }, () => calls.push('second capture'));
    dispatch(keyboardEvent(), () => calls.push('target'));
    expect(calls).toEqual(['capture', 'second capture']);
  });

  it('does not consume an unmatched event', () => {
    const { host, dispatch } = shortcutWindow();
    const dispatcher = createShortcutDispatcher(host, noModal);
    const handler = mock(() => {});
    dispatcher.subscribe({ ...mode, capture: true }, handler);
    dispatcher.subscribe(mode, handler);
    const event = keyboardEvent({ key: 'x' });
    dispatch(event, handler);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(false);
    expect(event.cancelBubble).toBe(false);
  });

  it('runs all same-phase matches in registration order with the original, consumed event', () => {
    const { host, dispatch } = shortcutWindow();
    const dispatcher = createShortcutDispatcher(host, noModal);
    const event = keyboardEvent();
    const calls: string[] = [];
    dispatcher.subscribe(mode, (received) => {
      expect(received).toBe(event);
      expect(received.defaultPrevented).toBe(true);
      expect(received.cancelBubble).toBe(true);
      calls.push('first');
    });
    dispatcher.subscribe(mode, (received) => {
      expect(received).toBe(event);
      calls.push('second');
    });
    dispatch(event);
    expect(calls).toEqual(['first', 'second']);
  });

  it('does not treat an already prevented event as a reason to skip shortcuts', () => {
    const { host, dispatch } = shortcutWindow();
    const dispatcher = createShortcutDispatcher(host, noModal);
    const handler = mock(() => {});
    dispatcher.subscribe(mode, handler);
    const event = keyboardEvent();
    event.preventDefault();
    dispatch(event);
    expect(handler).toHaveBeenCalledWith(event);
  });

  it('skips subscriptions removed during dispatch and defers newly added subscriptions', () => {
    const { host, dispatch } = shortcutWindow();
    const dispatcher = createShortcutDispatcher(host, noModal);
    const calls: string[] = [];
    dispatcher.subscribe(mode, () => {
      calls.push('first');
      leaveSecond();
      dispatcher.subscribe(mode, () => calls.push('new'));
    });
    const leaveSecond = dispatcher.subscribe(mode, () => calls.push('removed'));
    dispatch(keyboardEvent());
    expect(calls).toEqual(['first']);
    calls.length = 0;
    dispatch(keyboardEvent());
    expect(calls).toEqual(['first', 'new']);
  });

  it('can remove the final subscription and resubscribe during its handler', () => {
    const { host, dispatch, listeners } = shortcutWindow();
    const dispatcher = createShortcutDispatcher(host, noModal);
    const calls: string[] = [];
    const leave = dispatcher.subscribe(mode, () => {
      calls.push('first');
      leave();
      dispatcher.subscribe(mode, () => calls.push('remounted'));
    });
    dispatch(keyboardEvent());
    expect(calls).toEqual(['first']);
    expect(listeners.size).toBe(1);
    dispatch(keyboardEvent());
    expect(calls).toEqual(['first', 'remounted']);
  });

  it('continues to later subscriptions after reporting a throwing handler', () => {
    const { host, dispatch } = shortcutWindow();
    const dispatcher = createShortcutDispatcher(host, noModal);
    const error = new Error('Shortcut failed');
    const later = mock(() => {});
    dispatcher.subscribe(mode, () => {
      throw error;
    });
    dispatcher.subscribe(mode, later);
    const event = keyboardEvent();
    dispatch(event);
    expect(host.reportError).toHaveBeenCalledWith(error);
    expect(later).toHaveBeenCalledWith(event);
  });

  it('honors stopImmediatePropagation and restores the original method after a throw', () => {
    const { host, dispatch } = shortcutWindow();
    const dispatcher = createShortcutDispatcher(host, noModal);
    const later = mock(() => {});
    dispatcher.subscribe(mode, (event) => {
      event.stopImmediatePropagation();
      throw new Error('Shortcut failed');
    });
    dispatcher.subscribe(mode, later);
    host.addEventListener('keydown', later, { capture: false });
    const event = keyboardEvent();
    const previous = Object.getOwnPropertyDescriptor(event, 'stopImmediatePropagation');
    const original = event.stopImmediatePropagation;
    dispatch(event);
    expect(later).not.toHaveBeenCalled();
    expect(host.reportError).toHaveBeenCalledTimes(1);
    expect(event.stopImmediatePropagation).toBe(original);
    expect(Object.getOwnPropertyDescriptor(event, 'stopImmediatePropagation')).toEqual(previous);
  });

  it('restores both inherited and own immediate-stop methods before returning to the host', () => {
    for (const ownMethod of [false, true]) {
      const { host, listeners } = shortcutWindow();
      const dispatcher = createShortcutDispatcher(host, noModal);
      dispatcher.subscribe(mode, () => {});
      const event = keyboardEvent();
      if (ownMethod) {
        Object.defineProperty(event, 'stopImmediatePropagation', {
          configurable: true,
          enumerable: true,
          writable: true,
          value: mock(() => {}),
        });
      }
      const previous = Object.getOwnPropertyDescriptor(event, 'stopImmediatePropagation');
      const original = event.stopImmediatePropagation;
      for (const registration of listeners) registration.listener(event);
      expect(event.stopImmediatePropagation).toBe(original);
      expect(Object.getOwnPropertyDescriptor(event, 'stopImmediatePropagation')).toEqual(previous);
    }
  });

  it('keeps repeat and composing rules per subscription', () => {
    const { host, dispatch } = shortcutWindow();
    const dispatcher = createShortcutDispatcher(host, noModal);
    const regular = mock(() => {});
    const stepped = mock(() => {});
    dispatcher.subscribe(mode, regular);
    dispatcher.subscribe({ ...mode, allowRepeat: true }, stepped);
    dispatch(keyboardEvent({ repeat: true }));
    expect(regular).not.toHaveBeenCalled();
    expect(stepped).toHaveBeenCalledTimes(1);
    dispatch(keyboardEvent({ isComposing: true }));
    expect(regular).not.toHaveBeenCalled();
    expect(stepped).toHaveBeenCalledTimes(1);
  });

  it('rechecks modal state for each subscriber and each event', () => {
    const { host, dispatch } = shortcutWindow();
    let modal = true;
    const doc: ModalQuery = { querySelector: () => (modal ? {} : null) };
    const dispatcher = createShortcutDispatcher(host, doc);
    const first = mock(() => {
      modal = true;
    });
    const second = mock(() => {});
    dispatcher.subscribe(mode, first);
    dispatcher.subscribe({ ...mode, suppressInEditable: false }, second);
    dispatch(keyboardEvent());
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    modal = false;
    dispatch(keyboardEvent());
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
  });

  it('keeps editable suppression per subscription', () => {
    class EditableElement {
      tagName = 'INPUT';
    }
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'HTMLElement');
    Object.defineProperty(globalThis, 'HTMLElement', { configurable: true, value: EditableElement });
    try {
      const { host, dispatch } = shortcutWindow();
      const dispatcher = createShortcutDispatcher(host, noModal);
      const suppressed = mock(() => {});
      const allowed = mock(() => {});
      dispatcher.subscribe(mode, suppressed);
      dispatcher.subscribe({ ...mode, suppressInEditable: false }, allowed);
      const event = keyboardEvent();
      Object.defineProperty(event, 'target', { value: new EditableElement() });
      dispatch(event);
      expect(suppressed).not.toHaveBeenCalled();
      expect(allowed).toHaveBeenCalledWith(event);
    } finally {
      if (previous) Object.defineProperty(globalThis, 'HTMLElement', previous);
      else Reflect.deleteProperty(globalThis, 'HTMLElement');
    }
  });

  it('isolates nested dispatch from the outer snapshot and immediate-stop state', () => {
    const { host, dispatch } = shortcutWindow();
    const dispatcher = createShortcutDispatcher(host, noModal);
    const outer = keyboardEvent();
    const inner = keyboardEvent();
    const calls: string[] = [];
    dispatcher.subscribe(mode, (event) => {
      calls.push(event === outer ? 'outer first' : 'inner first');
      if (event === outer) dispatch(inner);
      else event.stopImmediatePropagation();
    });
    dispatcher.subscribe(mode, () => calls.push('outer second'));
    dispatch(outer);
    expect(calls).toEqual(['outer first', 'inner first', 'outer second']);
  });

  it('keeps subscriptions distinct even when they share a handler', () => {
    const { host, dispatch } = shortcutWindow();
    const dispatcher = createShortcutDispatcher(host, noModal);
    const handler = mock(() => {});
    const leaveFirst = dispatcher.subscribe(mode, handler);
    dispatcher.subscribe(mode, handler);
    dispatch(keyboardEvent());
    expect(handler).toHaveBeenCalledTimes(2);
    leaveFirst();
    dispatch(keyboardEvent());
    expect(handler).toHaveBeenCalledTimes(3);
  });

  it('preserves exact modifiers and physical-key matching', () => {
    const { host, dispatch } = shortcutWindow();
    const dispatcher = createShortcutDispatcher(host, noModal);
    const handler = mock(() => {});
    const zoom: ShortcutEntry = SHORTCUTS['canvas.zoom-in-alt'];
    dispatcher.subscribe(zoom, handler);
    dispatch(keyboardEvent({ key: '+', code: 'Equal', shiftKey: true }));
    expect(handler).toHaveBeenCalledTimes(1);
    dispatch(keyboardEvent({ key: '+', code: 'Equal', shiftKey: true, metaKey: true }));
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
