import type { WindowControlsEdge } from '@studio/events';

import { studioIfPresent } from '../bridge.js';
import type { ComboStyle } from './combo.js';

/** Only the Mac puts its window buttons first, and only the Mac draws key glyphs; everywhere else names its keys (ONL-3187). */
export function keyStyleFor(controls: WindowControlsEdge | undefined): ComboStyle {
  return controls === undefined || controls === 'leading' ? 'mac' : 'windows';
}

/** This tab's own style. A surface the chrome view draws reads `keyStyleFor` off its `windowControls` prop instead. */
export function keyStyle(): ComboStyle {
  return keyStyleFor(studioIfPresent()?.windowControls);
}
