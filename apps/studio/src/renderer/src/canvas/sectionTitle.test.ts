import { expect, test } from 'bun:test';
import { sectionDesignInsets, sectionTitleLift } from './sectionTitle.js';

const section = { id: 'section', type: 'section', position: { x: 0, y: 0 }, width: 900, height: 800 };
const frame = { id: 'frame', type: 'frame', position: { x: 24, y: 48 }, width: 390, height: 720 };
const artifact = { ...frame, id: 'artifact', type: 'artifact', position: { x: 440, y: 16 } };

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
