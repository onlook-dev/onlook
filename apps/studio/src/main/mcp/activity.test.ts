import { afterEach, beforeEach, expect, jest, test } from 'bun:test';
import { createActivity, QUIET_MS } from './activity.js';

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

test("a Project's tab works while calls reach it and stills on its own quiet, apart from other Projects", () => {
  const tabs: string[] = [];
  const activity = createActivity((cwd, isWorking) => tabs.push(`${cwd}:${String(isWorking)}`));
  activity.began('/a')();
  jest.advanceTimersByTime(QUIET_MS / 2);
  activity.began('/b')();
  jest.advanceTimersByTime(QUIET_MS / 2);
  expect(tabs).toEqual(['/a:true', '/b:true', '/a:false']);
});

test('a long call keeps the tab working however long it runs', () => {
  const tabs: string[] = [];
  const activity = createActivity((cwd, isWorking) => tabs.push(`${cwd}:${String(isWorking)}`));
  const done = activity.began('/a');
  jest.advanceTimersByTime(QUIET_MS * 10);
  expect(tabs).toEqual(['/a:true']);
  done();
  jest.advanceTimersByTime(QUIET_MS);
  expect(tabs).toEqual(['/a:true', '/a:false']);
});
