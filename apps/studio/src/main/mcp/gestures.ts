import type { OutsideAgentGesture } from '@studio/events';

type GestureKind = OutsideAgentGesture['kind'];

/** `call` plays as the call starts; `answer` only once it has answered without error. */
const GESTURES: Partial<Record<string, { kind: GestureKind; at: 'call' | 'answer' }>> = {
  read_frame: { kind: 'trace', at: 'call' },
  capture_frame: { kind: 'shutter', at: 'answer' },
};

export async function withGesture<R extends { content: unknown[]; isError?: boolean }>(
  tool: string,
  nodeId: string | undefined,
  play: (kind: GestureKind, nodeId: string) => void,
  run: () => Promise<R>,
): Promise<R> {
  const gesture = nodeId === undefined ? undefined : GESTURES[tool];
  if (gesture === undefined || nodeId === undefined) return run();
  if (gesture.at === 'call') play(gesture.kind, nodeId);
  const result = await run();
  if (gesture.at === 'answer' && result.isError !== true) play(gesture.kind, nodeId);
  return result;
}
