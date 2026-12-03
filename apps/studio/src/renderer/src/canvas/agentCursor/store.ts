import { create } from 'zustand';
import type { OutsideAgentPresence } from '@studio/events';

export interface AgentCursorState {
  presence: OutsideAgentPresence | null;
  /** What the cursor draws: the live presence, or the last one while it leaves. */
  shown: OutsideAgentPresence | null;
  /** The last move the cursor finished travelling to. */
  landedMove: number | null;
}

const EMPTY: AgentCursorState = { presence: null, shown: null, landedMove: null };

export const useAgentCursorStore = create<AgentCursorState>()(() => ({ ...EMPTY }));

export function receivePresence(presence: OutsideAgentPresence | null): void {
  useAgentCursorStore.setState((state) => ({ presence, shown: presence ?? state.shown }));
}

export function noteCursorLanded(move: number): void {
  if (useAgentCursorStore.getState().landedMove !== move) useAgentCursorStore.setState({ landedMove: move });
}

export function noteCursorGone(): void {
  if (useAgentCursorStore.getState().presence === null) useAgentCursorStore.setState({ shown: null, landedMove: null });
}

export function resetAgentCursor(): void {
  useAgentCursorStore.setState({ ...EMPTY });
}
