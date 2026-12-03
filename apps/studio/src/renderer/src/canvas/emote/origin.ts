type Point = { x: number; y: number };
type Camera = { x: number; y: number; zoom: number };
type Box = { x: number; y: number; width: number; height: number };
type Span = { left: number; right: number; top: number; bottom: number };

/** Screen px between the bottom of the canvas in view and a burst that rises from it, clear of the controls along that edge. */
export const CANVAS_LIFT = 96;
const EDGE = 48;

let cursorTip: (() => Point | null) | null = null;

/** The agent's cursor registers where its tip is, in canvas coordinates, while it shows; a burst then rises from it. */
export function setEmoteCursor(read: (() => Point | null) | null): void {
  cursorTip = read;
}

export function paneToCanvas(point: Point, camera: Camera): Point {
  return { x: (point.x - camera.x) / camera.zoom, y: (point.y - camera.y) / camera.zoom };
}

export function cursorNow(): Point | null {
  return cursorTip?.() ?? null;
}

const clamp = (value: number, low: number, high: number): number => Math.min(Math.max(value, low), high);

/** Where a burst starts, in canvas coordinates: the cursor, else the bottom of the named Frame where it is in view, else the bottom centre of the canvas the panels leave in view. */
export function emoteOrigin({ frame, camera, span }: { frame: Box | null; camera: Camera; span: Span }): { at: Point; from: 'cursor' | 'frame' | 'canvas' } {
  const cursor = cursorNow();
  if (cursor !== null) return { at: cursor, from: 'cursor' };
  const toCanvas = (x: number, y: number): Point => paneToCanvas({ x, y }, camera);
  const floor = span.bottom - CANVAS_LIFT;
  if (frame !== null) {
    const left = frame.x * camera.zoom + camera.x;
    const top = frame.y * camera.zoom + camera.y;
    const right = left + frame.width * camera.zoom;
    const bottom = top + frame.height * camera.zoom;
    if (right > span.left && left < span.right && bottom > span.top && top < floor) {
      return { at: toCanvas(clamp((left + right) / 2, span.left + EDGE, span.right - EDGE), Math.min(bottom, floor)), from: 'frame' };
    }
  }
  return { at: toCanvas((span.left + span.right) / 2, floor), from: 'canvas' };
}
