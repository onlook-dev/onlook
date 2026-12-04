import { afterEach, describe, expect, it } from 'bun:test';
import { CANVAS_LIFT, emoteOrigin, paneToCanvas, setEmoteCursor } from './origin.js';

const CAMERA = { x: 0, y: 0, zoom: 1 };
const SPAN = { left: 300, right: 1100, top: 0, bottom: 800 };

describe('where an agent’s emote rises from', () => {
  afterEach(() => setEmoteCursor(null));

  it('from the agent’s cursor whenever one is shown, over a Frame it names', () => {
    setEmoteCursor(() => ({ x: 40, y: 60 }));
    expect(emoteOrigin({ frame: { x: 0, y: 0, width: 400, height: 300 }, camera: CAMERA, span: SPAN })).toEqual({ at: { x: 40, y: 60 }, from: 'cursor' });
  });

  it('from the bottom of the Frame it names when no cursor shows', () => {
    expect(emoteOrigin({ frame: { x: 400, y: 100, width: 400, height: 300 }, camera: CAMERA, span: SPAN })).toEqual({ at: { x: 600, y: 400 }, from: 'frame' });
  });

  it('from within the visible canvas when the Frame runs past it, in canvas coordinates at any zoom', () => {
    const tall = emoteOrigin({ frame: { x: 400, y: 0, width: 400, height: 5_000 }, camera: { x: -100, y: 0, zoom: 2 }, span: SPAN });
    expect(tall.from).toBe('frame');
    expect(tall.at.y * 2).toBe(SPAN.bottom - CANVAS_LIFT);
  });

  it('from the bottom centre of the canvas the panels leave in view, with no cursor and no Frame, or a Frame out of view', () => {
    const centre = { at: { x: (SPAN.left + SPAN.right) / 2, y: SPAN.bottom - CANVAS_LIFT }, from: 'canvas' } as const;
    expect(emoteOrigin({ frame: null, camera: CAMERA, span: SPAN })).toEqual(centre);
    expect(emoteOrigin({ frame: { x: 5_000, y: 0, width: 400, height: 300 }, camera: CAMERA, span: SPAN })).toEqual(centre);
  });

  it('a cursor tip read in pane px is drawn back at that same pane point at any camera', () => {
    const camera = { x: -140, y: 60, zoom: 2.5 };
    const at = paneToCanvas({ x: 500, y: 320 }, camera);
    expect({ x: at.x * camera.zoom + camera.x, y: at.y * camera.zoom + camera.y }).toEqual({ x: 500, y: 320 });
  });
});
