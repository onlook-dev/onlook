import { expect, test } from 'bun:test';
import { isSectionNameOverhanging, sectionDesignInsets, sectionNameWidth, sectionTitleLift } from './sectionTitle.js';

const section = { id: 'section', type: 'section', position: { x: 0, y: 0 }, width: 900, height: 800 };
const frame = { id: 'frame', type: 'frame', position: { x: 24, y: 48 }, width: 390, height: 720 };
const artifact = { ...frame, id: 'artifact', type: 'sample', position: { x: 440, y: 16 } };

test('clears even a two-line Frame bar as the gap shrinks on screen', () => {
  const insets = sectionDesignInsets([section, frame], section.id, null);
  expect(sectionTitleLift(insets, 0.2)).toBeCloseTo(24.4);
  expect(sectionTitleLift(insets, 0.5)).toBe(10);
  expect(sectionTitleLift(insets, 1)).toBe(0);
});

test('clears the highest design label, including Artifact labels', () => {
  const insets = sectionDesignInsets([section, frame, artifact], section.id, null);
  expect(sectionTitleLift(insets, 1)).toBe(6);
});

test('ignores hidden and unrelated nodes and follows the painted position during a copy drag', () => {
  const nodes = [section, { ...frame, position: { x: -300, y: 0 } }, { ...artifact, hidden: true }];
  expect(sectionTitleLift(sectionDesignInsets(nodes, section.id, null), 0.2)).toBe(0);
  const planted = new Map([[frame.id, frame.position]]);
  expect(sectionTitleLift(sectionDesignInsets(nodes, section.id, planted), 0.2)).toBeCloseTo(24.4);
});

test('keeps nested titles on separate rows when a Frame is close to the inner top edge', () => {
  const inner = { ...section, id: 'inner', position: { x: 0, y: 130 }, height: 660 };
  const child = { ...frame, position: { x: 0, y: 145 }, height: 620 };
  const nodes = [section, inner, child];
  const lift = (id: string) => sectionTitleLift(sectionDesignInsets(nodes, id, null), 0.2);
  expect(lift(section.id)).toBe(lift(inner.id));
});

test('holds the name on a readable line once the Section shrinks past it (ONL-3675)', () => {
  expect(sectionNameWidth(section.width, 1)).toBe(900);
  expect(sectionNameWidth(section.width, 0.5)).toBe(450);
  expect(sectionNameWidth(section.width, 0.08)).toBe(120);
  expect(sectionNameWidth(0, 1)).toBe(120);
});

test('says when the line reaches past the Section, which is when the name needs backing (ONL-3675)', () => {
  expect(isSectionNameOverhanging(section.width, 1)).toBe(false);
  expect(isSectionNameOverhanging(section.width, 0.14)).toBe(false);
  expect(isSectionNameOverhanging(section.width, 0.13)).toBe(true);
  expect(isSectionNameOverhanging(160, 0.5)).toBe(true);
});

test('ignores a resting Frame below the zoom where its bar is hidden', () => {
  expect(sectionTitleLift(sectionDesignInsets([section, frame], section.id, null), 0.1)).toBe(0);
  const held = { ...frame, selected: true };
  expect(sectionTitleLift(sectionDesignInsets([section, held], section.id, null), 0.1)).toBeCloseTo(29.2);
});
