import { create } from 'zustand';
import type { OutsideAgentFollowEnd, OutsideAgentPresence } from '@studio/events';
import { studio } from '../../bridge.js';

export interface AgentCursorState {
  presence: OutsideAgentPresence | null;
  /** What the cursor draws: the live presence, or the last one while it leaves. */
  shown: OutsideAgentPresence | null;
  /** The last move the cursor finished travelling to. */
  landedMove: number | null;
  following: boolean;
  /** The Frame a capture just answered for, flashed once per `seq`. */
  shutter: { nodeId: string; seq: number } | null;
}

const EMPTY: AgentCursorState = { presence: null, shown: null, landedMove: null, following: true, shutter: null };

export const useAgentCursorStore = create<AgentCursorState>()(() => ({ ...EMPTY }));

export function receivePresence(presence: OutsideAgentPresence | null, following: boolean): void {
  useAgentCursorStore.setState((state) => ({ presence, shown: presence ?? state.shown, following }));
}

export function stopFollowing(why: OutsideAgentFollowEnd): void {
  const state = useAgentCursorStore.getState();
  if (!state.following || state.presence === null) return;
  useAgentCursorStore.setState({ following: false });
  studio().outsideAgentFollow({ following: false, why });
}

export function startFollowing(): void {
  if (useAgentCursorStore.getState().following) return;
  useAgentCursorStore.setState({ following: true });
  studio().outsideAgentFollow({ following: true });
}

export function noteCursorLanded(move: number): void {
  if (useAgentCursorStore.getState().landedMove !== move) useAgentCursorStore.setState({ landedMove: move });
}

export function noteCursorGone(): void {
  if (useAgentCursorStore.getState().presence === null) useAgentCursorStore.setState({ shown: null, landedMove: null });
}

export function flashShutter(nodeId: string, seq: number): void {
  useAgentCursorStore.setState({ shutter: { nodeId, seq } });
}

export function endShutter(seq: number): void {
  if (useAgentCursorStore.getState().shutter?.seq === seq) useAgentCursorStore.setState({ shutter: null });
}

export function resetAgentCursor(): void {
  useAgentCursorStore.setState({ ...EMPTY });
}
