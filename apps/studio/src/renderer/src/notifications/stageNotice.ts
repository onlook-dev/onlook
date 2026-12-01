import { create } from 'zustand';
import type { ReactNode } from 'react';

const NOTICE_MS = 2400;
export const NOTICE_RISE_MS = 180;

export type NoticePlace = 'toolbar' | 'mode-band';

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
  notices: Record<NoticePlace, StageNotice | null>;
  stages: Record<NoticePlace, number>;
}

const EMPTY: StageNoticeState = { notices: { toolbar: null, 'mode-band': null }, stages: { toolbar: 0, 'mode-band': 0 } };

export const useStageNotice = create<StageNoticeState>(() => EMPTY);
let nextId = 0;
const clearTimers: Partial<Record<NoticePlace, ReturnType<typeof setTimeout>>> = {};

export function resetStageNotices(): void {
  for (const place of Object.keys(clearTimers) as NoticePlace[]) clearTimeout(clearTimers[place]);
  useStageNotice.setState(EMPTY);
}

export function hasNoticeStage(place: NoticePlace): boolean {
  return useStageNotice.getState().stages[place] > 0;
}

export function claimNoticeStage(place: NoticePlace): () => void {
  const shift = (by: number) => useStageNotice.setState((state) => ({ stages: { ...state.stages, [place]: state.stages[place] + by } }));
  shift(1);
  return () => {
    shift(-1);
    if (useStageNotice.getState().stages[place] > 0) return;
    clearTimeout(clearTimers[place]);
    useStageNotice.setState((state) => ({ notices: { ...state.notices, [place]: null } }));
  };
}

/** A place takes a notice with an action only while it is drawn and not already holding one, so no such notice is lost or overwritten. */
export function canTakeActionNotice(place: NoticePlace): boolean {
  return hasNoticeStage(place) && useStageNotice.getState().notices[place]?.action === undefined;
}

export function showStageNotice(place: NoticePlace, body: ReactNode, action?: StageNoticeAction): void {
  nextId += 1;
  const id = nextId;
  useStageNotice.setState((state) => ({ notices: { ...state.notices, [place]: { id, body, ...(action === undefined ? {} : { action }) } } }));
  clearTimeout(clearTimers[place]);
  if (action !== undefined) return;
  clearTimers[place] = setTimeout(() => dismissStageNotice(place, id), NOTICE_MS);
}

export function dismissStageNotice(place: NoticePlace, id: number): void {
  if (useStageNotice.getState().notices[place]?.id !== id) return;
  useStageNotice.setState((state) => ({ notices: { ...state.notices, [place]: null } }));
}
