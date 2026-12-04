import type { OutsideAgentChange, OutsideAgentGesture } from '@studio/events';

export interface GestureSink {
  next: () => number;
  send: (gesture: OutsideAgentGesture) => void;
}

/** `call` plays as the call starts; `answer` only once it has answered without error. */
const LOOKS: Partial<Record<string, { kind: 'trace' | 'shutter'; at: 'call' | 'answer' }>> = {
  read_frame: { kind: 'trace', at: 'call' },
  capture_frame: { kind: 'shutter', at: 'answer' },
};

const CHANGES: Partial<Record<string, OutsideAgentChange>> = {
  move_frame: 'move',
  move_frames: 'move',
  remove_frame: 'remove',
  remove_frames: 'remove',
  move_nodes_to_page: 'remove',
  create_frame: 'draw',
  create_section: 'draw',
  duplicate_frames: 'appear',
  create_text: 'appear',
  create_image: 'appear',
};

export function withoutCursor(gesture: OutsideAgentGesture): OutsideAgentGesture | null {
  if (gesture.kind === 'trace') return null;
  return gesture.kind === 'brace' ? { ...gesture, cursor: false } : gesture;
}

/** `made` names the object a creation made, once it has run. */
export async function withGesture<R extends { content: unknown[]; isError?: boolean }>(tool: string, nodeId: string | undefined, sink: GestureSink, run: () => Promise<R>, made?: () => string | undefined): Promise<R> {
  const change = CHANGES[tool];
  if (change !== undefined) {
    const seq = sink.next();
    sink.send({ seq, kind: 'brace', change });
    let ok = false;
    try {
      const result = await run();
      ok = result.isError !== true;
      return result;
    } finally {
      sink.send({ seq, kind: 'land', change, ok, nodeId: made?.() ?? nodeId ?? null });
    }
  }
  const look = nodeId === undefined ? undefined : LOOKS[tool];
  if (look === undefined || nodeId === undefined) return run();
  if (look.at === 'call') sink.send({ seq: sink.next(), kind: look.kind, nodeId });
  const result = await run();
  if (look.at === 'answer' && result.isError !== true) sink.send({ seq: sink.next(), kind: look.kind, nodeId });
  return result;
}
