import { describe, expect, it } from 'bun:test';

import { hasClippedNodes, hasVisibleNodes, type VisibilityNode, type ViewportTransform } from './visibility.js';

const IDENTITY: ViewportTransform = [0, 0, 1];
const PANE = { width: 800, height: 600 };

function node(
  x: number,
  y: number,
  width: number | null = 100,
  height: number | null = 100,
): VisibilityNode {
  return { position: { x, y }, width, height };
}

describe('hasVisibleNodes', () => {
  it('sees a node fully inside the viewport', () => {
    expect(hasVisibleNodes([node(100, 100)], IDENTITY, PANE)).toBe(true);
  });

  it('sees nothing when every node is off screen', () => {
    const nodes = [
      node(-500, -500),
      node(2000, 2000),
      node(2000, 100),
      node(100, -500),
    ];
    expect(hasVisibleNodes(nodes, IDENTITY, PANE)).toBe(false);
  });

  it('sees a node that only straddles an edge', () => {
    expect(hasVisibleNodes([node(-50, 100)], IDENTITY, PANE)).toBe(true);
  });

  it('treats a touching edge as NOT visible', () => {
    expect(hasVisibleNodes([node(-100, 100)], IDENTITY, PANE)).toBe(false);
    expect(hasVisibleNodes([node(800, 100)], IDENTITY, PANE)).toBe(false);
  });

  it('sees ANY one node, not the first', () => {
    const nodes = [node(5000, 5000), node(200, 200), node(-9000, -9000)];
    expect(hasVisibleNodes(nodes, IDENTITY, PANE)).toBe(true);
  });

  it('sees nothing while the pane is unmeasured', () => {
    const overOrigin = node(-50, -50);
    expect(hasVisibleNodes([overOrigin], IDENTITY, { width: 0, height: 600 })).toBe(false);
    expect(hasVisibleNodes([overOrigin], IDENTITY, { width: 800, height: 0 })).toBe(false);
  });

  it('reads pan and zoom out of the transform', () => {
    expect(hasVisibleNodes([node(900, 100)], IDENTITY, PANE)).toBe(false);
    expect(hasVisibleNodes([node(900, 100)], [-400, 0, 1], PANE)).toBe(true);
    expect(hasVisibleNodes([node(900, 100)], [0, 0, 0.5], PANE)).toBe(true);
  });

  it('treats an unmeasured node as a zero-area point', () => {
    expect(hasVisibleNodes([node(100, 100, 0, 0)], IDENTITY, PANE)).toBe(true);
    expect(hasVisibleNodes([{ position: { x: 100, y: 100 } }], IDENTITY, PANE)).toBe(true);
    expect(hasVisibleNodes([node(0, 100, 0, 0)], IDENTITY, PANE)).toBe(false);
  });
});

describe('hasClippedNodes', () => {
  it('finds a node the pane cuts at each edge', () => {
    expect(hasClippedNodes([node(-50, 100)], IDENTITY, PANE)).toBe(true);
    expect(hasClippedNodes([node(750, 100)], IDENTITY, PANE)).toBe(true);
    expect(hasClippedNodes([node(100, -50)], IDENTITY, PANE)).toBe(true);
    expect(hasClippedNodes([node(100, 550)], IDENTITY, PANE)).toBe(true);
  });

  it('leaves a node fully inside the pane alone', () => {
    expect(hasClippedNodes([node(100, 100)], IDENTITY, PANE)).toBe(false);
  });

  it('leaves a node entirely off screen alone — that is where the person panned away from', () => {
    expect(hasClippedNodes([node(-500, -500), node(2000, 2000), node(2000, 100)], IDENTITY, PANE)).toBe(false);
  });

  it('leaves a node too large for the pane alone — that is a person come close', () => {
    expect(hasClippedNodes([node(-100, 100, 1000, 100)], IDENTITY, PANE)).toBe(false);
    expect(hasClippedNodes([node(100, -100, 100, 1000)], IDENTITY, PANE)).toBe(false);
  });

  it('finds that same node once the zoom leaves room for it', () => {
    expect(hasClippedNodes([node(-100, 100, 1000, 100)], [0, 0, 0.5], PANE)).toBe(true);
  });

  it('finds ANY one cut node among whole ones', () => {
    expect(hasClippedNodes([node(100, 100), node(-50, 100), node(5000, 5000)], IDENTITY, PANE)).toBe(true);
  });

  it('answers false while the pane is unmeasured, as the visible read does', () => {
    expect(hasClippedNodes([node(-50, 100)], IDENTITY, { width: 0, height: 600 })).toBe(false);
    expect(hasClippedNodes([node(-50, 100)], IDENTITY, { width: 800, height: 0 })).toBe(false);
    expect(hasClippedNodes([], IDENTITY, PANE)).toBe(false);
  });

  it('reads pan and zoom out of the transform', () => {
    expect(hasClippedNodes([node(750, 100)], [-400, 0, 1], PANE)).toBe(false);
    expect(hasClippedNodes([node(750, 100)], IDENTITY, PANE)).toBe(true);
    expect(hasClippedNodes([node(750, 100)], [0, 0, 0.5], PANE)).toBe(false);
  });

  it('treats a node resting exactly on an edge as whole, not cut', () => {
    expect(hasClippedNodes([node(0, 0)], IDENTITY, PANE)).toBe(false);
    expect(hasClippedNodes([node(700, 500)], IDENTITY, PANE)).toBe(false);
  });
});
