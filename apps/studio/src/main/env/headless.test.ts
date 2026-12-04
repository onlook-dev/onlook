import { expect, test } from 'bun:test';
import { headlessChromiumSwitches, hiddenViewsDraw } from './headless.js';

test('a never-shown launch keeps drawing unless it asks to background like a person', () => {
  expect(headlessChromiumSwitches('1', undefined)).toEqual(['disable-renderer-backgrounding', 'disable-backgrounding-occluded-windows']);
  expect(headlessChromiumSwitches('1', 'person')).toEqual([]);
});

test('a person never gets the headless switches', () => {
  expect(headlessChromiumSwitches(undefined, undefined)).toEqual([]);
  expect(headlessChromiumSwitches(undefined, 'kept')).toEqual([]);
});

test('hidden views draw exactly when the switches were applied', () => {
  expect(hiddenViewsDraw({ agentHeadless: '1', backgrounding: undefined })).toBe(true);
  expect(hiddenViewsDraw({ agentHeadless: '1', backgrounding: 'person' })).toBe(false);
  expect(hiddenViewsDraw({ agentHeadless: undefined, backgrounding: undefined })).toBe(false);
});
