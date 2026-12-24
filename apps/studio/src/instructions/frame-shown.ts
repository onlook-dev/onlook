import type { FrameServerCover, FrameShown } from '@studio/events';

const SERVER_WORDS: Record<FrameServerCover, string> = {
  'non-started': 'its dev server is not running. Start it to bring the page back.',
  dead: 'its dev server stopped. Start it to bring the page back.',
  'users-own': 'their own server on this port is down. You cannot start it; ask them to.',
  occupied: 'another app holds this port.',
  container: 'a container holds this port.',
};

export interface FrameShownContext {
  /** The `frame-covers` flag: off it, main's notices are what the user sees (ONL-2960). */
  covers: boolean;
  clearQuoteTool?: string;
  /** What to say instead of offering Start, when the person stopped this server themselves; the caller decides it applies (ONL-3763). */
  stopped?: string;
}

/** What the user sees over or instead of a frame's page, for the agent's capture and for a frame tool that cannot reach the page. */
export function frameShownWords(shown: FrameShown | undefined, context: FrameShownContext): string | undefined {
  const { covers, clearQuoteTool, stopped } = context;
  switch (shown?.kind) {
    case undefined:
    case 'page':
      return undefined;
    case 'quote':
      if (!covers) return undefined;
      return clearQuoteTool === undefined
        ? 'The user sees a quote over this frame, not the page.'
        : `The user sees your quote over this frame, not the page. ${clearQuoteTool} removes it.`;
    case 'cover':
      return stopped === undefined
        ? `The user sees ${covers ? 'a cover' : 'a notice'} instead of this page: ${SERVER_WORDS[shown.cover]}`
        : `The user sees ${covers ? 'a cover' : 'a notice'} instead of this page. ${stopped}`;
    case 'load-failed':
      return 'The user sees a notice that this page failed to load, instead of the page.';
    case 'crashed':
      return 'The user sees a notice that this page crashed, not that its server stopped. Restart opens the page again.';
    case 'unreachable':
      return 'The user sees a notice that this page is not answering, instead of the page.';
    case 'loading':
      return covers
        ? 'The page has not painted yet. The user sees an empty frame.'
        : 'The page has not painted yet. The user sees a loading label, or the frame’s last picture.';
    case 'starting':
      return covers
        ? 'The app is starting and the page has not painted yet. The user sees a cover saying the app is starting.'
        : 'The app is starting and the page has not painted yet. The user sees a loading label.';
  }
}
