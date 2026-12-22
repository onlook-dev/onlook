import { describe, expect, it } from 'bun:test';
import {
  BAR_CLEARANCE,
  barClearances,
  clearanceAbove,
  clearancesAbove,
  frameBarPhase,
  frameChromeBar,
  frameChromeLayout,
  plantedPositions,
} from './bar.js';
import { chromeBarHeight, CHROME_MIN_ZOOM } from './geometry.js';

const STACKED = [
  { id: 'above', x: 0, y: 0, width: 480, height: 360 },
  { id: 'below', x: 0, y: 400, width: 480, height: 360 },
];

/** The gap in the ticket's layout: 480×360 Frames 40 canvas px apart. */
const GAP = 40;

const resting = {
  clearanceAbove: GAP,
  zoom: 1,
  isSelected: false,
  isHovered: false,
  isFocused: false,
  isEditingAddress: false,
  isDragging: false,
};

describe('clearance above a Frame', () => {
  it('measures the gap to the Frame above and leaves the top row clear', () => {
    const clearances = clearancesAbove(STACKED);
    expect(clearances.get('below')).toBe(GAP);
    expect(clearances.get('above')).toBe(Infinity);
  });

  it('ignores Frames beside, below and level with it', () => {
    const beside = { id: 'beside', x: 520, y: 0, width: 480, height: 360 };
    const level = { id: 'level', x: 0, y: 400, width: 480, height: 360 };
    expect(clearancesAbove([beside, STACKED[1]!]).get('below')).toBe(Infinity);
    expect(clearancesAbove([level, { ...STACKED[1]!, id: 'other' }]).get('other')).toBe(Infinity);
    expect(clearancesAbove([{ ...STACKED[0]!, y: 900 }, STACKED[1]!]).get('below')).toBe(Infinity);
  });

  it('takes the nearest Frame above, and reads an overlap as no clearance at all', () => {
    const higher = { id: 'higher', x: 0, y: -600, width: 480, height: 360 };
    expect(clearancesAbove([higher, ...STACKED]).get('below')).toBe(GAP);
    expect(clearancesAbove([{ ...STACKED[0]!, height: 440 }, STACKED[1]!]).get('below')).toBe(-40);
  });

  it('counts a partial horizontal overlap and ignores Frames that only touch its sides', () => {
    expect(clearancesAbove([{ ...STACKED[0]!, x: 470 }, STACKED[1]!]).get('below')).toBe(GAP);
    expect(clearancesAbove([{ ...STACKED[0]!, x: 480 }, STACKED[1]!]).get('below')).toBe(Infinity);
  });

  it('measures Artifacts and skips hidden nodes, Sections, text and images', () => {
    const node = (type: string, hidden = false) => ({
      id: 'above', type, hidden, position: { x: 0, y: 0 }, width: 480, height: 360,
    });
    const below = { id: 'below', type: 'frame', position: { x: 0, y: 400 }, width: 480, height: 360 };
    expect(clearanceAbove([node('sample'), below], 'below')).toBe(GAP);
    expect(clearanceAbove([node('frame', true), below], 'below')).toBe(Infinity);
    for (const type of ['section', 'text', 'image']) {
      expect(clearanceAbove([node(type), below], 'below')).toBe(Infinity);
    }
  });

  // Every Frame asks on every pan, zoom and drag tick, so the answer is measured per layout, not per asker (ONL-3413).
  it('measures one layout once, however many Frames ask for it', () => {
    const nodes = [
      { id: 'above', type: 'frame', position: { x: 0, y: 0 }, width: 480, height: 360 },
      { id: 'below', type: 'frame', position: { x: 0, y: 400 }, width: 480, height: 360 },
    ];
    expect(barClearances(nodes)).toBe(barClearances(nodes));
    expect(barClearances([...nodes])).not.toBe(barClearances(nodes));
  });
});

describe("a Frame bar's phase", () => {
  it('stands in the gap above the Frame when the gap fits', () => {
    expect(frameBarPhase({ ...resting, clearanceAbove: Infinity, zoom: 0.25 })).toBe('shown');
    expect(frameBarPhase({ ...resting, zoom: BAR_CLEARANCE / GAP })).toBe('shown');
  });

  it('stands clear of the Frame above when the gap has closed', () => {
    for (const zoom of [0.25, 0.46, 0.5]) {
      expect(frameBarPhase({ ...resting, zoom })).toBe('clear');
    }
  });

  // The bar carries the address, Reload, the menu and the handle the Frame is dragged by.
  it('stays with a selected, hovered or armed Frame, at every zoom', () => {
    for (const zoom of [0.25, 0.46, 0.5]) {
      expect(frameBarPhase({ ...resting, zoom, isSelected: true })).toBe('shown');
      expect(frameBarPhase({ ...resting, zoom, isHovered: true })).toBe('shown');
      expect(frameBarPhase({ ...resting, zoom, isFocused: true })).toBe('shown');
    }
  });

  it('stands clear of a Frame it overlaps, and comes back for the Frame the pointer is on', () => {
    const overlapping = { ...resting, clearanceAbove: -160 };
    for (const zoom of [0.5, 1, 2]) {
      expect(frameBarPhase({ ...overlapping, zoom })).toBe('clear');
      expect(frameBarPhase({ ...overlapping, zoom, isSelected: true })).toBe('shown');
      expect(frameBarPhase({ ...overlapping, zoom, isHovered: true })).toBe('shown');
    }
  });

  it('never leaves while the address is being edited or the Frame dragged by it', () => {
    for (const zoom of [CHROME_MIN_ZOOM / 2, 0.25, 0.5, 1]) {
      expect(frameBarPhase({ ...resting, zoom, isEditingAddress: true })).toBe('shown');
      expect(frameBarPhase({ ...resting, zoom, isDragging: true })).toBe('shown');
    }
  });

  // A pick clears the whole-Frame selection, and the bar is where the user picks it up again (ONL-3698).
  it('leaves a Frame too small on screen to carry one, unless it is selected or armed', () => {
    const tiny = { ...resting, clearanceAbove: Infinity, zoom: CHROME_MIN_ZOOM / 2 };
    expect(frameBarPhase(tiny)).toBe('small');
    expect(frameBarPhase({ ...tiny, isHovered: true })).toBe('small');
    expect(frameBarPhase({ ...tiny, isFocused: true })).toBe('shown');
    expect(frameBarPhase({ ...tiny, isSelected: true })).toBe('shown');
  });
});

describe('an ⌥-drag source', () => {
  const doc = { nodes: { above: { x: 0, y: 0 }, below: { x: 0, y: 400 } } };
  const nodes = [
    { id: 'above', type: 'frame', position: { x: 600, y: 900 }, width: 480, height: 360 },
    { id: 'below', type: 'frame', position: { x: 0, y: 400 }, width: 480, height: 360 },
  ];

  // The source is drawn where the document puts it while React Flow carries its wrapper to the pointer (ONL-2128).
  it('is measured where it is drawn, not where its wrapper has gone', () => {
    const planted = plantedPositions({ members: new Set(['above']), isCancelled: false }, doc);
    expect(clearanceAbove(nodes, 'below', planted)).toBe(GAP);
    expect(clearanceAbove(nodes, 'below')).toBe(Infinity);
  });

  it('plants nothing while no ⌥-drag is in flight, or once one is cancelled', () => {
    expect(plantedPositions(null, doc)).toBeNull();
    expect(plantedPositions({ members: new Set(['above']), isCancelled: true }, doc)).toBeNull();
  });

  it('hands every Frame in one drag the same map', () => {
    const drag = { members: new Set(['above']), isCancelled: false };
    expect(plantedPositions(drag, doc)).toBe(plantedPositions(drag, doc));
  });
});

describe("the chrome layout a Frame's width leaves room for", () => {
  const held = { hasName: true, clearanceAbove: Infinity, isFocused: false };

  it('keeps the page title beside the name while the Frame is wide', () => {
    expect(frameChromeLayout({ ...held, frameWidth: 320, isSelected: false })).toBe('full');
    expect(frameChromeLayout({ ...held, frameWidth: 320, isSelected: true })).toBe('full');
  });

  // The width the ticket's phone Frame sits at from roughly 41% to 77% zoom (ONL-3650).
  it('gives a held narrow Frame its own name beside the controls', () => {
    expect(frameChromeLayout({ ...held, frameWidth: 200, isSelected: true })).toBe('name-with-controls');
    expect(frameChromeLayout({ ...held, frameWidth: 200, isSelected: false })).toBe('wrapped');
  });

  // A pick clears the whole-Frame selection, so the armed Frame keeps the layout the selected one had (ONL-3698).
  it('gives an armed Frame the layout a selected one has, at every width', () => {
    for (const frameWidth of [320, 299, 200, 160, 159, 150]) {
      expect(frameChromeLayout({ ...held, frameWidth, isSelected: false, isFocused: true }))
        .toBe(frameChromeLayout({ ...held, frameWidth, isSelected: true }));
    }
    expect(frameChromeLayout({ ...held, frameWidth: 200, isSelected: false, isFocused: true })).toBe('name-with-controls');
  });

  it('drops the controls once even a held Frame is too narrow for them', () => {
    expect(frameChromeLayout({ ...held, frameWidth: 150, isSelected: true })).toBe('wrapped');
  });

  it('changes layout at the width each threshold names, not a pixel to either side', () => {
    expect(frameChromeLayout({ ...held, frameWidth: 300, isSelected: false })).toBe('full');
    expect(frameChromeLayout({ ...held, frameWidth: 299, isSelected: false })).toBe('wrapped');
    expect(frameChromeLayout({ ...held, frameWidth: 299, isSelected: true })).toBe('name-with-controls');
    expect(frameChromeLayout({ ...held, frameWidth: 160, isSelected: true })).toBe('name-with-controls');
    expect(frameChromeLayout({ ...held, frameWidth: 159, isSelected: true })).toBe('wrapped');
  });

  it('wraps the name only where the gap above fits a taller bar, and only with a name to show', () => {
    const fits = BAR_CLEARANCE + chromeBarHeight(true) - chromeBarHeight(false);
    expect(frameChromeLayout({ ...held, clearanceAbove: fits, frameWidth: 150, isSelected: false })).toBe('wrapped');
    expect(frameChromeLayout({ ...held, clearanceAbove: fits - 1, frameWidth: 150, isSelected: false })).toBe('compact');
    expect(frameChromeLayout({ ...held, clearanceAbove: fits - 1, frameWidth: 150, isSelected: true })).toBe('compact');
    expect(frameChromeLayout({ ...held, hasName: false, frameWidth: 150, isSelected: false })).toBe('compact');
  });

  it('asks the bar for the saved name wherever the page title no longer fits', () => {
    expect(frameChromeBar('full')).toEqual({ compact: false, prefersFrameName: false, wrapsName: false });
    expect(frameChromeBar('name-with-controls')).toEqual({ compact: false, prefersFrameName: true, wrapsName: false });
    expect(frameChromeBar('wrapped')).toEqual({ compact: true, prefersFrameName: true, wrapsName: true });
    expect(frameChromeBar('compact')).toEqual({ compact: true, prefersFrameName: true, wrapsName: false });
  });
});
