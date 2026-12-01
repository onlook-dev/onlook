import { afterEach, expect, it } from 'bun:test';
import { claimNoticeStage, dismissStageNotice, hasNoticeStage, resetStageNotices, showStageNotice, useStageNotice } from './stageNotice.js';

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
