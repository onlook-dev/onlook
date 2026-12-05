import type { FrameNotDrawing } from '../telemetry/events.js';

export type NotDrawingWhy = Exclude<FrameNotDrawing, 'none'>;

export interface TabDrawingFacts {
  minimized: boolean;
  tabShown: boolean;
  /** Main launched with Chromium's keep-drawing switches, so a hidden view still draws. */
  hiddenViewsDraw: boolean;
}

export const NOT_DRAWING_PREFIX = 'FRAME_NOT_DRAWING:';
const FRESH_FAILED = " Onlook then loaded the Frame's saved URL out of sight for a fresh screenshot, and that failed too: ";

const WHERE: Record<NotDrawingWhy, string> = {
  minimized: "Onlook's window is minimized",
  'background-tab': "This Frame's Project tab is behind another tab in Onlook",
  'off-screen': "Onlook isn't on screen",
};

const WHYS = Object.keys(WHERE) as NotDrawingWhy[];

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

/** The fact a not-drawing refusal names, whatever was appended to it, for the reply that a fresh page stood in. */
export function notDrawingFactIn(reason: string): string | undefined {
  const why = WHYS.find((candidate) => reason.startsWith(notDrawingReason(candidate)));
  return why === undefined ? undefined : notDrawingFact(why);
}

export function liveOnlyNotDrawingReason(reason: string): string {
  return `${reason} Capture again without setup_script for a fresh load of the Frame's saved URL, which will not show what the setup script changed.`;
}

export function freshAlsoFailedReason(liveReason: string, freshReason: string): string {
  return `${liveReason}${FRESH_FAILED}${freshReason}`;
}

/** The fresh load's own reason, so its failure is counted as what it was. */
export function freshFailureIn(reason: string): string | undefined {
  const at = reason.startsWith(NOT_DRAWING_PREFIX) ? reason.indexOf(FRESH_FAILED) : -1;
  return at < 0 ? undefined : reason.slice(at + FRESH_FAILED.length);
}

type TabDrawingReader = (contentsId: number) => TabDrawingFacts | undefined;

let tabDrawing: TabDrawingReader | undefined;

export function seatTabDrawing(reader: TabDrawingReader | undefined): void {
  tabDrawing = reader;
}

export function tabDrawingFacts(contentsId: number): TabDrawingFacts | undefined {
  return tabDrawing?.(contentsId);
}
