import type { CanvasPageId } from './canvas.js';

/** `add` puts a shared Canvas, by its link, on this one; `dismiss` turns down one that arrived from a browser. */
export type CanvasLinkRequest = 'status' | 'start' | 'stop' | 'copy' | 'dismiss' | { add: string };

export type CanvasLinkProblem = 'no-frames' | 'no-cloudflared' | 'failed';

export type CanvasLinkStatus = (
  | { phase: 'off'; problem?: CanvasLinkProblem }
  | { phase: 'starting' }
  /** One link at a time across the app; `isHere` is false when it shows another Project's Canvas. */
  | { phase: 'live'; url: string; isHere: boolean }
) & {
  /** A link someone asked to open here and hasn't answered yet. */
  incoming?: string;
  /** Answers `add`: the page the shared Canvas landed on, or why it didn't. */
  added?: { pageId: CanvasPageId } | { problem: 'bad-link' | 'unreachable' };
};
