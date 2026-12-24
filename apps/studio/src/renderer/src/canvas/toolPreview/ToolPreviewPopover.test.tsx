import '../../testing/dom.js';
import { afterEach, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { WindowControlsEdge } from '@studio/events';

import { installBridge } from '../../testing/bridge.js';
import { macGlyphsIn } from '../../testing/keyGlyphs.js';
import { ToolPreviewPopover } from './ToolPreviewPopover.js';

const own = window.studio;
afterEach(() => { window.studio = own; });

/** The Section preview, whose `shift+s` draws a modifier Astryx's `Kbd` spelled on no platform (ONL-3187). */
function popover(controls: WindowControlsEdge): string {
  installBridge({ windowControls: controls });
  return renderToStaticMarkup(<ToolPreviewPopover state={{ id: 'section', x: 120 }} id="tool-preview" />);
}

it('draws the Mac glyphs where the window buttons lead (ONL-3187)', () => {
  const markup = popover('leading');
  expect(markup).toContain('⇧');
  expect(markup).toContain('>S<');
});

it('names every key instead of drawing Mac glyphs where the window buttons trail (ONL-3187)', () => {
  const markup = popover('trailing');
  expect(macGlyphsIn(markup)).toEqual([]);
  expect(markup).toContain('>Shift<');
  expect(markup).toContain('>S<');
});
