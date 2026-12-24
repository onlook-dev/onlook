import '../testing/dom.js';
import { afterEach, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { WindowControlsEdge } from '@studio/events';

import { installBridge } from '../testing/bridge.js';
import { macGlyphsIn } from '../testing/keyGlyphs.js';
import { ToolHint } from './ToolHint.js';

const own = window.studio;
afterEach(() => { window.studio = own; });

/** `shift+s` draws a modifier Astryx's `Kbd` spelled on no platform, so it is the chord that proves the swap (ONL-3187). */
function hint(controls: WindowControlsEdge): string {
  installBridge({ windowControls: controls });
  return renderToStaticMarkup(<ToolHint label="Section tool" shortcut="canvas.tool-section" />);
}

it('draws the Mac glyphs where the window buttons lead (ONL-3187)', () => {
  const markup = hint('leading');
  expect(markup).toContain('⇧');
  expect(markup).toContain('>S<');
});

it('names every key instead of drawing Mac glyphs where the window buttons trail (ONL-3187)', () => {
  const markup = hint('trailing');
  expect(macGlyphsIn(markup)).toEqual([]);
  expect(markup).toContain('>Shift<');
  expect(markup).toContain('>S<');
});
