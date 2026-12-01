import { describe, expect, it } from 'bun:test';
import { BAR_CLEARANCE, barClearances, clearanceAbove, clearancesAbove, frameBarPhase } from './bar.js';
import { CHROME_MIN_ZOOM } from './geometry.js';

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
    expect(clearanceAbove([node('artifact'), below], 'below')).toBe(GAP);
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

  // The send-back's first case: hiding the bar took the address, Reload, the menu and the drag handle with it.
  it('stays with a selected or hovered Frame, at every zoom', () => {
    for (const zoom of [0.25, 0.46, 0.5]) {
      expect(frameBarPhase({ ...resting, zoom, isSelected: true })).toBe('shown');
      expect(frameBarPhase({ ...resting, zoom, isHovered: true })).toBe('shown');
    }
  });

  // The second: overlapping Frames left the top one with no reachable bar at any zoom.
  it('stands clear of a Frame it overlaps, and comes back for the Frame the pointer is on', () => {
    const overlapping = { ...resting, clearanceAbove: -160 };
    for (const zoom of [0.5, 1, 2]) {
      expect(frameBarPhase({ ...overlapping, zoom })).toBe('clear');
      expect(frameBarPhase({ ...overlapping, zoom, isSelected: true })).toBe('shown');
      expect(frameBarPhase({ ...overlapping, zoom, isHovered: true })).toBe('shown');
    }
  });

  // The third: zooming out mid-edit dropped the typed address, and a drag lost the bar under the pointer.
  it('never leaves while the address is being edited or the Frame dragged by it', () => {
    for (const zoom of [0.25, 0.5, 1]) {
      expect(frameBarPhase({ ...resting, zoom, isEditingAddress: true })).toBe('shown');
      expect(frameBarPhase({ ...resting, zoom, isDragging: true })).toBe('shown');
    }
  });

  it('leaves a Frame too small on screen to carry one, unless it is selected', () => {
    const tiny = { ...resting, clearanceAbove: Infinity, zoom: CHROME_MIN_ZOOM / 2 };
    expect(frameBarPhase(tiny)).toBe('small');
    expect(frameBarPhase({ ...tiny, isHovered: true })).toBe('small');
    expect(frameBarPhase({ ...tiny, isSelected: true })).toBe('shown');
  });
});
