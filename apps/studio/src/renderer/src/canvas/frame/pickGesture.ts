/** The shield's press. Every phase states what ends it, so a press abandoned by a cancel, a mode switch or a teardown cannot swallow the next pick (ONL-3698). */
export type PickPress = 'inert' | 'idle' | 'pressed' | 'suppressed';

/** Screen px a press may travel and still release as a pick, which is React Flow's own click distance (ONL-3698). */
export const PICK_PRESS_TRAVEL = 3;

export type PickPressEvent =
  | { kind: 'gate'; canPick: boolean }
  | { kind: 'pointerdown'; isPrimary: boolean }
  | { kind: 'pointermove'; gestureInFlight: boolean; travel: number }
  | { kind: 'pointercancel' }
  | { kind: 'pointerleave' }
  | { kind: 'click' };

export function pickPressAfter(press: PickPress, event: PickPressEvent): PickPress {
  switch (event.kind) {
    case 'gate':
      if (!event.canPick) return 'inert';
      return press === 'inert' ? 'idle' : press;
    // Also the reset: a press released off the shield leaves a mark no click here clears (ONL-3698).
    case 'pointerdown':
      return event.isPrimary && (press === 'idle' || press === 'suppressed') ? 'pressed' : press;
    // Travel suppresses on its own: a plain Frame drag is nobody's gesture in flight, and its release lands back on the shield (ONL-3698).
    case 'pointermove':
      return (event.gestureInFlight || event.travel > PICK_PRESS_TRAVEL) && press === 'pressed' ? 'suppressed' : press;
    // A press that left the shield is a drag, and the mark outlives the leave so a return cannot release as a pick (ONL-3698).
    case 'pointerleave':
      return press === 'pressed' ? 'suppressed' : press;
    case 'pointercancel':
    case 'click':
      return press === 'pressed' || press === 'suppressed' ? 'idle' : press;
    default: {
      const unreached: never = event;
      throw new Error(`unhandled pick press event ${(unreached as { kind: string }).kind}`);
    }
  }
}

/** A release with no press of its own still picks: the shield has no keyboard path, so a click on it is nobody else's gesture (ONL-3698). */
export function clickSendsPick(press: PickPress, gestureInFlight: boolean): boolean {
  return (press === 'idle' || press === 'pressed') && !gestureInFlight;
}
