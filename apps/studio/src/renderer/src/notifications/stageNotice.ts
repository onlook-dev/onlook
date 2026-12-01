import { create } from 'zustand';
import type { ReactNode } from 'react';

const NOTICE_MS = 2400;
export const NOTICE_RISE_MS = 180;

export interface StageNoticeAction {
  label: string;
  onPress: () => void;
}

export interface StageNotice {
  id: number;
  body: ReactNode;
  action?: StageNoticeAction;
}

interface StageNoticeState {
  notice: StageNotice | null;
  stages: number;
}

export const useStageNotice = create<StageNoticeState>(() => ({ notice: null, stages: 0 }));
let nextId = 0;
let clearTimer: ReturnType<typeof setTimeout> | undefined;

export function hasNoticeStage(): boolean {
  return useStageNotice.getState().stages > 0;
}

export function claimNoticeStage(): () => void {
  useStageNotice.setState((state) => ({ stages: state.stages + 1 }));
  return () => useStageNotice.setState((state) => ({ stages: state.stages - 1 }));
}

export function showStageNotice(body: ReactNode, action?: StageNoticeAction): void {
  nextId += 1;
  const id = nextId;
  useStageNotice.setState({ notice: { id, body, ...(action === undefined ? {} : { action }) } });
  clearTimeout(clearTimer);
  if (action !== undefined) return;
  clearTimer = setTimeout(() => dismissStageNotice(id), NOTICE_MS);
}

export function dismissStageNotice(id: number): void {
  if (useStageNotice.getState().notice?.id === id) useStageNotice.setState({ notice: null });
}
