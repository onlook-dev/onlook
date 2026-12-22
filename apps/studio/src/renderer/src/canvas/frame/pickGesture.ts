/** The shield's press. Every phase states what ends it, so a press abandoned by a cancel, a mode switch or a teardown cannot swallow the next pick (ONL-3698). */
export type PickPress = 'inert' | 'idle' | 'pressed' | 'suppressed';

export type PickPressEvent =
  | { kind: 'gate'; canPick: boolean }
  | { kind: 'pointerdown'; isPrimary: boolean }
  | { kind: 'pointermove'; gestureInFlight: boolean }
  | { kind: 'pointercancel' }
  | { kind: 'pointerleave' }
  | { kind: 'click' };

export function pickPressAfter(press: PickPress, event: PickPressEvent): PickPress {
  switch (event.kind) {
    case 'gate':
      if (!event.canPick) return 'inert';
      return press === 'inert' ? 'idle' : press;
    case 'pointerdown':
      return event.isPrimary && press === 'idle' ? 'pressed' : press;
    // The ⌥-drag registers at React Flow's drag start, after the press, and `onNodeDragStop` clears it before the release (ONL-3698).
    case 'pointermove':
      return event.gestureInFlight && press === 'pressed' ? 'suppressed' : press;
    case 'pointercancel':
    case 'pointerleave':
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
