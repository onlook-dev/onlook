import type { CanvasDocId, CanvasNodeId, CanvasPageId } from './canvas.js';
import type { ElementEvidence } from './elements.js';
import type { OutsideAgentName } from './outside-agent-names.js';

export const OUTSIDE_AGENT_LINE_LIMIT = 120;

export interface OutsideAgentPresence {
  agent: OutsideAgentName | null;
  /** A new value is a new move, even to the same object. */
  move: number;
  /** `selector` names one element in the target Frame's page for Onlook to outline. */
  target: { nodeId: CanvasNodeId; selector?: string } | null;
  parked: boolean;
  /** The agent's own words, never empty. */
  say: string | null;
  working: boolean;
  /** A new value asks a following view to fill itself with the target. */
  fit: number;
}

export interface OutsideAgentPresenceEvent {
  docId: CanvasDocId;
  presence: OutsideAgentPresence | null;
  /** The person follows the agent's cursor: their view moves with it. */
  following: boolean;
  /** The last Follow press or stop from this canvas that main has seen; the tab trusts `following` only once this reaches its own. */
  intent: number;
}

/** Something the agent did to an object, played once; a newer `seq` replaces one still playing. */
export type OutsideAgentGesture =
  | { seq: number; kind: 'trace' | 'shutter'; nodeId: CanvasNodeId }
  /** Sent before a change lands, so the canvas keeps showing what was there until the change's gesture plays. */
  | { seq: number; kind: 'brace'; change: OutsideAgentChange; /** false: another session holds the Project's cursor, so the change plays without it. */ cursor?: false }
  /** The braced change answered; `ok` false drops the brace with nothing played. */
  | { seq: number; kind: 'land'; change: OutsideAgentChange; ok: boolean; nodeId: CanvasNodeId | null };

/** `draw` drags the new object out like a marquee; `appear` fades it in. */
export type OutsideAgentChange = 'move' | 'remove' | 'draw' | 'appear';

export interface OutsideAgentGestureEvent {
  docId: CanvasDocId;
  gesture: OutsideAgentGesture;
}

export type OutsideAgentFollowEnd = 'pan' | 'zoom' | 'click' | 'escape' | 'tab' | 'page';

/** `docId` names the canvas whose Follow control the person pressed. */
export type OutsideAgentFollowChange = { docId: CanvasDocId; intent: number } & ({ following: true } | { following: false; why: OutsideAgentFollowEnd });

export interface OutsideAgentViewRequest {
  requestId: number;
  docId: CanvasDocId;
  /** Answer once the cursor and the view have stopped moving, within a bound. */
  settle: boolean;
}

export interface OutsideAgentViewAnswer {
  requestId: number;
  pageId: CanvasPageId | null;
  zoom: number;
  /** The canvas area the person sees, panels excluded, in canvas units. */
  visible: { x: number; y: number; width: number; height: number };
  inView: { id: CanvasNodeId; whole: boolean }[];
  cursor: { nodeId: CanvasNodeId | null; arrived: boolean; onScreen: boolean } | null;
  /** Onlook's window is on the person's screen: not hidden, minimized or covered. */
  windowShown: boolean;
  /** Objects in selection order, the latest last, and the elements picked inside Frames. */
  selected: { nodeIds: CanvasNodeId[]; elements: { frameId: CanvasNodeId; evidence: ElementEvidence; stale: boolean }[] };
}
