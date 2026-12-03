import { afterEach, beforeEach, expect, jest, test } from 'bun:test';
import type { OutsideAgentBand } from '@studio/events';
import { createActivity, QUIET_MS, SHOWN_MS } from './activity.js';

function recorded() {
  const band: (OutsideAgentBand | undefined)[] = [];
  const tabs: string[] = [];
  const activity = createActivity({
    band: (state) => band.push(state),
    tab: (cwd, isWorking) => tabs.push(`${cwd}:${String(isWorking)}`),
  });
  return { activity, band, tabs, last: () => band.at(-1) };
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

test('the band names the agent from its first call, working while the call runs', () => {
  const { activity, last } = recorded();
  expect(last()).toBeUndefined();
  activity.began('codex');
  expect(last()).toEqual({ agent: 'codex', isWorking: true });
});

test('the dot stills after a quiet stretch, and the agent leaves the band only much later', () => {
  const { activity, last } = recorded();
  activity.began('claude-code')();
  jest.advanceTimersByTime(QUIET_MS - 1);
  expect(last()).toEqual({ agent: 'claude-code', isWorking: true });
  jest.advanceTimersByTime(1);
  expect(last()).toEqual({ agent: 'claude-code', isWorking: false });
  jest.advanceTimersByTime(SHOWN_MS - QUIET_MS - 1);
  expect(last()).toEqual({ agent: 'claude-code', isWorking: false });
  jest.advanceTimersByTime(1);
  expect(last()).toBeUndefined();
});

test('a long call keeps the dot working however long it runs', () => {
  const { activity, last } = recorded();
  const done = activity.began('codex');
  jest.advanceTimersByTime(SHOWN_MS * 2);
  expect(last()).toEqual({ agent: 'codex', isWorking: true });
  done();
  jest.advanceTimersByTime(QUIET_MS);
  expect(last()).toEqual({ agent: 'codex', isWorking: false });
});

test("a Project's tab works while calls reach it and stills on its own quiet, apart from other Projects", () => {
  const { activity, tabs } = recorded();
  activity.began('codex', '/a')();
  jest.advanceTimersByTime(QUIET_MS / 2);
  activity.began('codex', '/b')();
  jest.advanceTimersByTime(QUIET_MS / 2);
  expect(tabs).toEqual(['/a:true', '/b:true', '/a:false']);
  expect(activity.lastProject()).toBe('/b');
});

test('a later call from another agent names that agent', () => {
  const { activity, last } = recorded();
  activity.began('codex')();
  activity.began(null)();
  expect(last()?.agent).toBe('codex');
  activity.began('antigravity')();
  expect(last()?.agent).toBe('antigravity');
});
