import { afterEach, expect, it } from 'bun:test';
import { claimNoticeStage, dismissStageNotice, hasNoticeStage, showStageNotice, useStageNotice } from './stageNotice.js';

afterEach(() => useStageNotice.setState({ notice: null, stages: 0 }));

it('has a stage only while one is claimed', () => {
  expect(hasNoticeStage()).toBe(false);
  const release = claimNoticeStage();
  expect(hasNoticeStage()).toBe(true);
  release();
  expect(hasNoticeStage()).toBe(false);
});

it('replaces the shown notice and dismisses only the one asked for', () => {
  showStageNotice('first');
  const first = useStageNotice.getState().notice!.id;
  showStageNotice('second', { label: 'Open', onPress: () => {} });
  dismissStageNotice(first);
  expect(useStageNotice.getState().notice?.body).toBe('second');
  dismissStageNotice(useStageNotice.getState().notice!.id);
  expect(useStageNotice.getState().notice).toBeNull();
});
