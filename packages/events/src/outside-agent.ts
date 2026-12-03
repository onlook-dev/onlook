import type { CanvasDocId, CanvasNodeId } from './canvas.js';
import type { OutsideAgentName } from './outside-agent-names.js';

export const OUTSIDE_AGENT_LINE_LIMIT = 120;

export interface OutsideAgentPresence {
  agent: OutsideAgentName | null;
  /** A new value is a new move, even to the same object. */
  move: number;
  target: { nodeId: CanvasNodeId } | null;
  parked: boolean;
  /** The agent's own words, never empty. */
  say: string | null;
  working: boolean;
}

export interface OutsideAgentPresenceEvent {
  docId: CanvasDocId;
  presence: OutsideAgentPresence | null;
}
