import { afterEach, expect, it } from 'bun:test';
import { canTakeActionNotice, claimNoticeStage, dismissStageNotice, hasNoticeStage, resetStageNotices, showStageNotice, useStageNotice } from './stageNotice.js';

afterEach(() => resetStageNotices());

it('has a stage only while one is claimed, per place', () => {
  const release = claimNoticeStage('mode-band');
  expect(hasNoticeStage('mode-band')).toBe(true);
  expect(hasNoticeStage('toolbar')).toBe(false);
  release();
  expect(hasNoticeStage('mode-band')).toBe(false);
});

it('keeps each place to its own notice and dismisses only the one asked for', () => {
  showStageNotice('toolbar', 'reloaded');
  const reloaded = useStageNotice.getState().notices.toolbar!.id;
  showStageNotice('mode-band', 'finished', { label: 'View', onPress: () => {} });
  dismissStageNotice('mode-band', reloaded);
  expect(useStageNotice.getState().notices['mode-band']?.body).toBe('finished');
  dismissStageNotice('toolbar', reloaded);
  expect(useStageNotice.getState().notices.toolbar).toBeNull();
});

it('clears a plain notice on its own, and keeps one with an action', () => {
  const realSetTimeout = globalThis.setTimeout;
  const fired: (() => void)[] = [];
  globalThis.setTimeout = ((fn: () => void) => { fired.push(fn); return 0; }) as unknown as typeof setTimeout;
  try {
    showStageNotice('toolbar', 'reloaded');
    fired.at(-1)!();
    expect(useStageNotice.getState().notices.toolbar).toBeNull();
    showStageNotice('mode-band', 'finished', { label: 'View', onPress: () => {} });
    expect(fired).toHaveLength(1);
    expect(useStageNotice.getState().notices['mode-band']?.body).toBe('finished');
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

it('forgets a place’s notice once its last stage is released', () => {
  const release = claimNoticeStage('mode-band');
  showStageNotice('mode-band', 'finished', { label: 'View', onPress: () => {} });
  release();
  expect(useStageNotice.getState().notices['mode-band']).toBeNull();
});

it('takes an action notice only on a drawn place that is not already holding one', () => {
  expect(canTakeActionNotice('mode-band')).toBe(false);
  claimNoticeStage('mode-band');
  expect(canTakeActionNotice('mode-band')).toBe(true);
  showStageNotice('mode-band', 'finished', { label: 'View', onPress: () => {} });
  expect(canTakeActionNotice('mode-band')).toBe(false);
});
