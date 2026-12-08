import { describe, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { CanvasToolbar } from './CanvasToolbar.js';
import { CANVAS_TOOLBAR, REGION } from '../layout.js';

const markup = (hasSectionTool: boolean): string =>
  renderToStaticMarkup(<CanvasToolbar hasSectionTool={hasSectionTool} />);

it('reserves the same height and bottom offset that the toolbar draws', () => {
  const toolbar = markup(true);
  const border = toolbar.match(/border:([\d.]+)px solid/)?.[1];
  const padding = toolbar.match(/;padding:([\d.]+)px/)?.[1];
  const controlHeights = [...toolbar.matchAll(/<button[^>]*style="[^"]*height:([\d.]+)px/g)].map(match => Number(match[1]));
  expect(controlHeights.length).toBeGreaterThan(0);
  expect(Math.max(...controlHeights)).toBe(CANVAS_TOOLBAR.controlHeight);
  expect(REGION.canvasToolbar).toBe(Math.max(...controlHeights) + 2 * (Number(padding) + Math.ceil(Number(border))) + CANVAS_TOOLBAR.bottom);
});

it('keeps the floating toolbar legible without filtering the live Canvas', () => {
  const toolbar = markup(false);
  expect(toolbar).not.toContain('backdrop-filter');
  expect(toolbar).toContain('background-color:var(--studio-ground)');
  expect(toolbar).toContain('background-image:linear-gradient(var(--color-background-surface), var(--color-background-surface))');
});

describe('the Section tool behind its flag (ONL-2661)', () => {
  it('offers the tool and its preview slot when Sections are on', () => {
    expect(markup(true)).toContain('data-preview="section"');
  });

  it('leaves the toolbar as it ships when Sections are off', () => {
    const off = markup(false);
    expect(off).not.toContain('data-preview="section"');
    expect(off).toContain('data-preview="frame"');
  });
});

describe('Start in a Project shown in place (ONL-3462)', () => {
  it('shows no hover preview while Start can do nothing, and stays disabled', () => {
    const toolbar = renderToStaticMarkup(<CanvasToolbar isOwnServer isRunEnabled={false} />);
    expect(toolbar).toContain('data-testid="canvas-run"');
    expect(toolbar).not.toContain('data-preview="run"');
    expect(toolbar).toMatch(/<button[^>]*data-testid="canvas-run"[^>]*disabled|<button[^>]*disabled[^>]*data-testid="canvas-run"/);
  });

  it("keeps Start's preview where Start works", () => {
    expect(renderToStaticMarkup(<CanvasToolbar isOwnServer isRunEnabled />)).toContain('data-preview="run"');
    expect(renderToStaticMarkup(<CanvasToolbar isRunEnabled={false} />)).toContain('data-preview="run"');
  });
});
