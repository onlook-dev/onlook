import { describe, expect, it, mock } from 'bun:test';
import { WINDOW_BAR_HEIGHT } from '@studio/events';
import { TabWindow } from './window.js';

describe('the selected tab recovery surface', () => {
  it('uses the working chrome view for recovery and restores exactly the normal band for healthy tabs', () => {
    const bounds: Electron.Rectangle[] = [];
    const raiseChrome = mock();
    const window = Object.assign(Object.create(TabWindow.prototype), {
      extent: { kind: 'band' }, tabRecovery: 'none',
      window: { isDestroyed: () => false, getContentBounds: () => ({ width: 1280, height: 720 }) },
      chrome: { setBounds: (value: Electron.Rectangle) => { bounds.push(value); }, getBounds: () => bounds.at(-1) },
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
