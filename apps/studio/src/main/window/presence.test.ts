import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'bun:test';
import { createWindowPresence, type PresenceWindow } from './presence.js';

function fakeWindow() {
  const state = { focused: false, visible: false, minimized: false };
  const emitter = Object.assign(new EventEmitter(), {
    isFocused: () => state.focused,
    isVisible: () => state.visible,
    isMinimized: () => state.minimized,
  });
  return { state, emitter, window: emitter as unknown as PresenceWindow };
}

describe('createWindowPresence', () => {
  it('counts no time on screen until the window is first shown', () => {
    let at = 0;
    const presence = createWindowPresence(() => at);
    const main = fakeWindow();
    presence.track(main.window);
    at = 1_000;
    expect(presence.totals()).toEqual({ unshown: 1_000, hidden: 0, unfocused: 0, focused: 0 });
    main.state.visible = true;
    main.emitter.emit('show');
    main.state.focused = true;
    main.emitter.emit('focus');
    at = 3_000;
    expect(presence.totals()).toEqual({ unshown: 1_000, hidden: 0, unfocused: 0, focused: 2_000 });
  });

  it('holds the clock unshown for a window that never shows, whatever its own state says', () => {
    let at = 0;
    const presence = createWindowPresence(() => at);
    const main = fakeWindow();
    main.state.focused = true;
    main.state.visible = true;
    presence.track(main.window);
    at = 5_000;
    expect(presence.totals()).toEqual({ unshown: 5_000, hidden: 0, unfocused: 0, focused: 0 });
    main.emitter.emit('focus');
    main.emitter.emit('blur');
    at = 7_000;
    expect(presence.totals()).toEqual({ unshown: 7_000, hidden: 0, unfocused: 0, focused: 0 });
  });

  it('reads a blurred lone window as on screen, not off screen', () => {
    let at = 0;
    const presence = createWindowPresence(() => at);
    const main = fakeWindow();
    presence.track(main.window);
    main.state.visible = true;
    main.emitter.emit('show');
    main.state.focused = true;
    main.emitter.emit('focus');
    at = 1_000;
    main.state.focused = false;
    main.emitter.emit('blur');
    at = 3_000;
    expect(presence.totals()).toEqual({ unshown: 0, hidden: 0, unfocused: 2_000, focused: 1_000 });
  });

  it('counts hidden and minimised as off screen and a restore behind another app as on screen', () => {
    let at = 0;
    const presence = createWindowPresence(() => at);
    const main = fakeWindow();
    presence.track(main.window);
    main.state.visible = true;
    main.state.focused = true;
    main.emitter.emit('show');
    main.emitter.emit('focus');
    at = 1_000;
    main.state.visible = false;
    main.state.focused = false;
    main.emitter.emit('hide');
    at = 2_000;
    main.state.visible = true;
    main.emitter.emit('show');
    at = 3_000;
    main.state.minimized = true;
    main.emitter.emit('minimize');
    at = 4_000;
    main.state.minimized = false;
    main.emitter.emit('restore');
    at = 5_000;
    expect(presence.totals()).toEqual({ unshown: 0, hidden: 2_000, unfocused: 2_000, focused: 1_000 });
  });

  it('keeps the app frontmost while a second window stays focused', () => {
    let at = 0;
    const presence = createWindowPresence(() => at);
    const main = fakeWindow();
    const second = fakeWindow();
    presence.track(main.window);
    presence.track(second.window);
    main.state.visible = true;
    main.state.focused = true;
    main.emitter.emit('show');
    main.emitter.emit('focus');
    at = 1_000;
    second.state.visible = true;
    second.emitter.emit('show');
    second.state.focused = true;
    second.emitter.emit('focus');
    main.state.focused = false;
    main.emitter.emit('blur');
    at = 2_000;
    main.state.visible = false;
    main.emitter.emit('hide');
    at = 3_000;
    expect(presence.totals()).toEqual({ unshown: 0, hidden: 0, unfocused: 0, focused: 3_000 });
  });

  it('falls to off screen when the second window closes behind a hidden main window', () => {
    let at = 0;
    const presence = createWindowPresence(() => at);
    const main = fakeWindow();
    const second = fakeWindow();
    presence.track(main.window);
    presence.track(second.window);
    main.state.visible = true;
    main.state.focused = true;
    main.emitter.emit('show');
    main.emitter.emit('focus');
    second.state.visible = true;
    second.emitter.emit('show');
    second.state.focused = true;
    main.state.focused = false;
    second.emitter.emit('focus');
    main.emitter.emit('blur');
    at = 1_000;
    main.state.visible = false;
    main.emitter.emit('hide');
    at = 2_000;
    second.state.visible = false;
    second.state.focused = false;
    second.emitter.emit('closed');
    at = 3_000;
    expect(presence.totals()).toEqual({ unshown: 0, hidden: 1_000, unfocused: 0, focused: 2_000 });
  });

  it('returns to unshown when the last shown window closes, and drops its listeners', () => {
    let at = 0;
    const presence = createWindowPresence(() => at);
    const main = fakeWindow();
    presence.track(main.window);
    main.state.visible = true;
    main.state.focused = true;
    main.emitter.emit('show');
    main.emitter.emit('focus');
    at = 1_000;
    main.emitter.emit('closed');
    at = 2_000;
    expect(presence.totals()).toEqual({ unshown: 1_000, hidden: 0, unfocused: 0, focused: 1_000 });
    for (const event of ['show', 'focus', 'blur', 'hide', 'minimize', 'restore', 'closed']) {
      expect(main.emitter.listenerCount(event)).toBe(0);
    }
  });

  it('takes the clock out of unshown when a later window shows, and ignores a closed one', () => {
    let at = 0;
    const presence = createWindowPresence(() => at);
    const main = fakeWindow();
    const second = fakeWindow();
    presence.track(main.window);
    main.state.visible = true;
    main.state.focused = true;
    main.emitter.emit('show');
    main.emitter.emit('focus');
    at = 1_000;
    main.emitter.emit('closed');
    at = 2_000;
    presence.track(second.window);
    second.state.visible = true;
    second.emitter.emit('show');
    main.emitter.emit('focus');
    main.emitter.emit('show');
    at = 3_000;
    expect(presence.totals()).toEqual({ unshown: 1_000, hidden: 0, unfocused: 1_000, focused: 1_000 });
  });

  it("settles on the set's own state whichever window reports first", () => {
    let at = 0;
    const presence = createWindowPresence(() => at);
    const main = fakeWindow();
    const second = fakeWindow();
    presence.track(main.window);
    presence.track(second.window);
    main.state.visible = true;
    second.state.visible = true;
    main.emitter.emit('show');
    second.emitter.emit('show');
    main.state.focused = true;
    main.emitter.emit('focus');
    at = 1_000;
    second.state.focused = true;
    second.emitter.emit('focus');
    main.state.focused = false;
    main.emitter.emit('blur');
    at = 2_000;
    second.state.focused = false;
    second.emitter.emit('blur');
    main.state.focused = true;
    main.emitter.emit('focus');
    at = 3_000;
    expect(presence.totals()).toEqual({ unshown: 0, hidden: 0, unfocused: 0, focused: 3_000 });
  });
});
