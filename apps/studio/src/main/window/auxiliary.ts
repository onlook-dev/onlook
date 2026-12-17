import type { BaseWindow } from 'electron';
import { devSwitches } from '../env/dev-switches.js';
import { isMac } from '../env/platform.js';
import { captionButtonsOverGround, DRAWS_CAPTION_BUTTONS } from '../tabs/caption-buttons.js';

export function auxiliaryWindowOptions(headerHeight: number, trafficLightPosition?: Electron.Point): Electron.BaseWindowConstructorOptions {
  return { show: false, autoHideMenuBar: true, backgroundColor: '#0a0a0a',
    ...(isMac() ? { titleBarStyle: 'hiddenInset' as const, ...(trafficLightPosition === undefined ? {} : { trafficLightPosition }) }
      : DRAWS_CAPTION_BUTTONS ? { titleBarStyle: 'hidden' as const, titleBarOverlay: captionButtonsOverGround(headerHeight) } : {}) };
}

export function showAuxiliaryWindow(window: BaseWindow): void {
  if (devSwitches.agentHeadless !== undefined) return;
  if (window.isMinimized()) window.restore();
  window.show();
}
