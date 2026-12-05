import type { CameraControls } from '../camera.js';
import { stopFollowing } from './store.js';

export const FOLLOW_CONTROL = 'data-follow-control';

/** A press on the canvas ends following, except on the Follow control itself. */
export function stopFollowingOnPress(event: { target: EventTarget | null }): void {
  if (event.target instanceof Element && event.target.closest(`[${FOLLOW_CONTROL}]`) !== null) return;
  stopFollowing('click');
}

/** A move with no event is the follow engine's or Onlook's own; one with an event is the person's gesture on the pane. */
export function stopFollowingOnCameraMove(event: { type: string; ctrlKey?: boolean } | null): void {
  if (event === null) return;
  stopFollowing(event.type === 'wheel' && event.ctrlKey === true ? 'zoom' : 'pan');
}

/** The person moved the camera themselves: following ends. The follow engine and Onlook's own placement never call this. */
export function personMovedCamera(why: 'pan' | 'zoom'): void {
  stopFollowing(why);
}

/** Every control a person presses ends following first; `placeOnOpen` is Onlook placing itself and leaves it alone. */
export function personCameraControls(controls: CameraControls): CameraControls {
  const byPerson = (move: () => void) => (): void => {
    personMovedCamera('zoom');
    move();
  };
  return {
    placeOnOpen: controls.placeOnOpen,
    fitAll: byPerson(controls.fitAll),
    fitSelection: byPerson(controls.fitSelection),
    zoomIn: byPerson(controls.zoomIn),
    zoomOut: byPerson(controls.zoomOut),
    zoomActual: byPerson(controls.zoomActual),
  };
}
