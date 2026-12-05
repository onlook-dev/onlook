import { afterEach, expect, test } from 'bun:test';
import {
  freshAlsoFailedReason,
  freshFailureIn,
  liveOnlyNotDrawingReason,
  notDrawingFactIn,
  notDrawingReason,
  notDrawingWhy,
  NOT_DRAWING_PREFIX,
  seatTabDrawing,
  tabDrawingFacts,
} from './not-drawing.js';

afterEach(() => seatTabDrawing(undefined));

const shown = { minimized: false, tabShown: true, hiddenViewsDraw: false };

test('a minimized window is named before the tab it holds', () => {
  expect(notDrawingWhy({ ...shown, minimized: true, tabShown: false })).toBe('minimized');
});

test('a tab behind another tab is named as such', () => {
  expect(notDrawingWhy({ ...shown, tabShown: false })).toBe('background-tab');
});

test('the shown tab of a window that is not minimized and still not drawing is only said to be off screen', () => {
  expect(notDrawingWhy(shown)).toBe('off-screen');
  expect(notDrawingWhy(undefined)).toBe('off-screen');
});

test('every reason carries the prefix the capture metrics key off', () => {
  for (const why of ['minimized', 'background-tab', 'off-screen'] as const) {
    expect(notDrawingReason(why).startsWith(`${NOT_DRAWING_PREFIX} `)).toBe(true);
  }
});

test('the drawing facts come from whatever main seated, for the tab asked about, and from nothing once unseated', () => {
  expect(tabDrawingFacts(4)).toBeUndefined();
  seatTabDrawing((contentsId) => ({ ...shown, tabShown: contentsId === 4 }));
  expect(tabDrawingFacts(4)?.tabShown).toBe(true);
  expect(tabDrawingFacts(5)?.tabShown).toBe(false);
  seatTabDrawing(undefined);
  expect(tabDrawingFacts(4)).toBeUndefined();
});

test('the fact behind a not-drawing refusal is found again, with or without text appended to it', () => {
  const fact = "This Frame's Project tab is behind another tab in Onlook, so Chromium is not drawing the Frame.";
  const reason = notDrawingReason('background-tab');
  expect(notDrawingFactIn(reason)).toBe(fact);
  expect(notDrawingFactIn(liveOnlyNotDrawingReason(reason))).toBe(fact);
  expect(notDrawingFactIn(freshAlsoFailedReason(reason, 'FRAME_CAPTURE_TIMEOUT: late'))).toBe(fact);
  expect(notDrawingFactIn('FRAME_VIEW_BUSY: the person is moving the canvas')).toBeUndefined();
});

test('the fresh load’s own reason is read back from a refusal whose fresh load failed too, and from nothing else', () => {
  const reason = notDrawingReason('minimized');
  expect(freshFailureIn(freshAlsoFailedReason(reason, 'FRAME_CAPTURE_TIMEOUT: late'))).toBe('FRAME_CAPTURE_TIMEOUT: late');
  expect(freshFailureIn(reason)).toBeUndefined();
  expect(freshFailureIn(liveOnlyNotDrawingReason(reason))).toBeUndefined();
});
