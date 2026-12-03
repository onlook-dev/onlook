import type { FrameNotDrawing } from '../telemetry/events.js';

export type NotDrawingWhy = Exclude<FrameNotDrawing, 'none'>;

export interface TabDrawingFacts {
  minimized: boolean;
  tabShown: boolean;
  /** Main launched with Chromium's keep-drawing switches, so a hidden view still draws. */
  hiddenViewsDraw: boolean;
}

export const NOT_DRAWING_PREFIX = 'FRAME_NOT_DRAWING:';

const WHERE: Record<NotDrawingWhy, string> = {
  minimized: "Onlook's window is minimized",
  'background-tab': "This Frame's Project tab is behind another tab in Onlook",
  'off-screen': "Onlook isn't on screen",
};

/** A hidden, covered or other-desktop window is one state: Onlook does not tell them apart (ONL-3479). */
export function notDrawingWhy(facts: TabDrawingFacts | undefined): NotDrawingWhy {
  if (facts?.minimized === true) return 'minimized';
  if (facts?.tabShown === false) return 'background-tab';
  return 'off-screen';
}

function notDrawingFact(why: NotDrawingWhy): string {
  return `${WHERE[why]}, so Chromium is not drawing the Frame.`;
}

export function notDrawingReason(why: NotDrawingWhy): string {
  return `${NOT_DRAWING_PREFIX} ${notDrawingFact(why)} Onlook cannot screenshot it as it is now.`;
}

type TabDrawingReader = (contentsId: number) => TabDrawingFacts | undefined;

let tabDrawing: TabDrawingReader | undefined;

export function seatTabDrawing(reader: TabDrawingReader | undefined): void {
  tabDrawing = reader;
}

export function tabDrawingFacts(contentsId: number): TabDrawingFacts | undefined {
  return tabDrawing?.(contentsId);
}
