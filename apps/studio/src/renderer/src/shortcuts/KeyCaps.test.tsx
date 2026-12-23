import '../testing/dom.js';
import { afterEach, describe, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { WindowControlsEdge } from '@studio/events';

import { installBridge } from '../testing/bridge.js';
import { KeyCaps } from './KeyCaps.js';

const own = window.studio;
afterEach(() => { window.studio = own; });

function caps(keys: string, controls: WindowControlsEdge): string {
  installBridge({ windowControls: controls });
  return renderToStaticMarkup(<KeyCaps keys={keys} />);
}

const texts = (markup: string): string[] => [...markup.matchAll(/<kbd[^>]*>([^<]*)<\/kbd>/gu)].map((match) => match[1] ?? '');

describe('a tool hint’s key caps', () => {
  it('draws the Mac glyphs where the window buttons lead', () => {
    expect(texts(caps('mod+shift+k', 'leading'))).toEqual(['⌘', '⇧', 'K']);
  });

  it('names every key, not only the modifier Astryx’s Kbd spells, where the buttons trail (ONL-3187)', () => {
    expect(texts(caps('mod+shift+k', 'trailing'))).toEqual(['Ctrl', 'Shift', 'K']);
    expect(texts(caps('shift+s', 'trailing'))).toEqual(['Shift', 'S']);
  });

  it('spells the chord for a screen reader, which announces a glyph as nothing', () => {
    expect(caps('mod+shift+k', 'leading')).toContain('aria-label="Command + Shift + K"');
    expect(caps('mod+shift+k', 'trailing')).toContain('aria-label="Control + Shift + K"');
  });

  it('carries Kbd’s own token names, so a surface re-pointing them styles these caps too', () => {
    const markup = caps('v', 'leading');
    expect(markup).toContain('min-width:var(--spacing-5)');
    expect(markup).toContain('background-color:var(--color-neutral)');
    expect(markup).toContain('font-size:var(--text-supporting-size)');
  });

  /* The edge is what makes the cap read as a key rather than a chip, and the Mac drew it before ONL-3187. */
  it('keeps Kbd’s raised bottom edge', () => {
    const markup = caps('v', 'leading');
    expect(markup).toContain('border-bottom-width:2px');
    expect(markup).toContain('border-bottom-style:solid');
    expect(markup).toContain('border-bottom-color:var(--color-border-emphasized)');
  });
});
