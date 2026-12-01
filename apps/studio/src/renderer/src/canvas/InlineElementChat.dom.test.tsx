import { describe, expect, it } from 'bun:test';
import '../testing/dom.js';
import { inlinePressOutcome } from './InlineElementChat.js';

describe('a press outside the inline chat', () => {
  const inside = (html: string, selector: string): Element => {
    const root = document.createElement('div');
    root.innerHTML = html;
    return root.querySelector(selector)!;
  };

  it('keeps the bubble for a press on itself or on a pick in a Frame', () => {
    expect(inlinePressOutcome(inside('<div data-testid="inline-element-anchor"><button id="t"></button></div>', '#t'), 'pointerdown')).toBe('keep');
    expect(inlinePressOutcome(inside('<div class="react-flow__node"><span id="t"></span></div>', '#t'), 'pointerdown')).toBe('keep');
  });

  it('closes only the bubble for a press in the chat panel, so the picks stay as context', () => {
    expect(inlinePressOutcome(inside('<section data-testid="chat-region"><textarea id="t"></textarea></section>', '#t'), 'pointerdown')).toBe('yield');
  });

  it('clears the picks for a press anywhere else, or a right-click on a Frame', () => {
    expect(inlinePressOutcome(inside('<main><div id="t"></div></main>', '#t'), 'pointerdown')).toBe('dismiss');
    expect(inlinePressOutcome(inside('<div class="react-flow__node"><span id="t"></span></div>', '#t'), 'contextmenu')).toBe('dismiss');
    expect(inlinePressOutcome(null, 'pointerdown')).toBe('dismiss');
  });
});
