import { describe, expect, it, mock } from 'bun:test';
import { WINDOW_BAR_HEIGHT } from '@studio/events';
import { TabWindow } from './window.js';

describe('the selected tab recovery surface', () => {
  it('raises a prepared view without resizing it', () => {
    const addChildView = mock();
    const raiseChrome = mock();
    const setBounds = mock();
    const window = Object.assign(Object.create(TabWindow.prototype), {
      window: { contentView: { addChildView } }, raiseChrome,
    }) as TabWindow;
    const view = { setBounds } as unknown as Electron.WebContentsView;
    window.attach(view);
    expect(addChildView).toHaveBeenCalledWith(view, undefined);
    expect(raiseChrome).toHaveBeenCalledTimes(1);
    expect(setBounds).not.toHaveBeenCalled();
  });

  it('does not resize any project when an already-resting top bar is rested again', () => {
    const laidOut = mock();
    const setBounds = mock();
    const window = Object.assign(Object.create(TabWindow.prototype), {
      extent: { kind: 'band' }, tabRecovery: 'none',
      window: { getContentBounds: () => ({ width: 1280, height: 720 }) },
      chrome: { setBounds, getBounds: () => ({ x: 0, y: 0, width: 1280, height: WINDOW_BAR_HEIGHT }) },
      bodyBounds: { x: 0, y: WINDOW_BAR_HEIGHT, width: 1280, height: 720 - WINDOW_BAR_HEIGHT },
      events: { laidOut },
    }) as TabWindow;
    for (let press = 0; press < 20; press += 1) window.expand({ kind: 'band' });
    expect(setBounds).not.toHaveBeenCalled();
    expect(laidOut).not.toHaveBeenCalled();
  });

  it('uses the working chrome view for recovery and restores exactly the normal band for healthy tabs', () => {
    const bounds: Electron.Rectangle[] = [];
    const raiseChrome = mock();
    const window = Object.assign(Object.create(TabWindow.prototype), {
      extent: { kind: 'band' }, tabRecovery: 'none',
      window: { isDestroyed: () => false, getContentBounds: () => ({ width: 1280, height: 720 }) },
      chrome: { setBounds: (value: Electron.Rectangle) => { bounds.push(value); }, getBounds: () => bounds.at(-1) ?? { x: 0, y: 0, width: 0, height: 0 } },
      bodyBounds: { x: 0, y: WINDOW_BAR_HEIGHT, width: 0, height: 0 },
      events: { laidOut: () => undefined }, raiseChrome,
    }) as TabWindow;
    window.showTabRecovery('none');
    expect(bounds).toEqual([]);
    window.showTabRecovery('retrying');
    expect(bounds.at(-1)?.height).toBe(720);
    window.expand({ kind: 'band' });
    expect(bounds.at(-1)?.height).toBe(720);
    window.showTabRecovery('failed');
    expect(bounds.at(-1)?.height).toBe(720);
    window.showTabRecovery('none');
    expect(bounds.at(-1)?.height).toBe(WINDOW_BAR_HEIGHT);
    expect(raiseChrome).toHaveBeenCalledTimes(2);
    const layouts = bounds.length;
    window.showTabRecovery('none');
    expect(bounds).toHaveLength(layouts);
  });
});
