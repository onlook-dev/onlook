import type { CanvasDocId } from './canvas.js';
import type { OutsideAgentName } from './outside-agent-names.js';

export const AGENT_FEELINGS = ['love', 'thinking', 'underwhelmed', 'applause', 'celebrate'] as const;
export type AgentFeeling = (typeof AGENT_FEELINGS)[number];

/** A burst of emoji an outside agent sends about its own work; it rises from the agent's cursor, else from `frameId`, else from the bottom of the canvas. */
export interface AgentEmoteEvent {
  docId: CanvasDocId;
  /** The canvas answers with it once it plays the burst. */
  seq: number;
  feeling: AgentFeeling;
  from: OutsideAgentName;
  frameId: string | null;
}

export interface AgentEmoteShown {
  docId: CanvasDocId;
  seq: number;
}
