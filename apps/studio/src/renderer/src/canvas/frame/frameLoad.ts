import type { FrameHealth } from '@studio/events';

import type { FrameLoadFailure } from './loadFailure.js';

/** `navigation` is the n-th load this Frame has started; a restart and a main-frame navigation each begin one (ONL-3407). */
export type FrameLoad =
  | { readonly phase: 'starting' | 'loading' | 'ready' | 'gone'; readonly navigation: number }
  | { readonly phase: 'failed'; readonly navigation: number; readonly failure?: FrameLoadFailure };

export type FrameLoadPhase = FrameLoad['phase'];

export type FrameLoadEvent =
  | { kind: 'restart' }
  | { kind: 'attachment-refused' }
  | { kind: 'did-start-navigation'; isMainFrame: boolean; isInPlace: boolean }
  | { kind: 'did-navigate' }
  | { kind: 'did-fail-load'; errorCode: number; isMainFrame: boolean; validatedURL: string; errorDescription: string }
  | { kind: 'did-stop-loading'; crashed: boolean; onMountUrl: boolean; mainFrameLoading: boolean }
  | { kind: 'render-process-gone' };

export const FRAME_LOAD_SEED: FrameLoad = { phase: 'starting', navigation: 0 };

/** `did-fail-load` fires with this for a redirect, a download or a superseded load, which is not a failure (ONL-2352). */
const ERR_ABORTED = -3;

/** `gone` is a latch: a dead renderer emits nothing, so a later event belongs to the document that died (ONL-3407). */
export function frameLoadAfter(load: FrameLoad, event: FrameLoadEvent): FrameLoad {
  switch (event.kind) {
    case 'restart':
      return { phase: 'starting', navigation: load.navigation + 1 };
    case 'attachment-refused':
      return load.phase === 'gone' ? load : { phase: 'failed', navigation: load.navigation };
    case 'did-start-navigation':
      if (!event.isMainFrame || event.isInPlace) return load;
      return { phase: 'loading', navigation: load.navigation + 1 };
    case 'did-navigate':
      return load;
    case 'did-fail-load':
      if (event.errorCode === ERR_ABORTED || !event.isMainFrame || load.phase === 'gone') return load;
      return {
        phase: 'failed',
        navigation: load.navigation,
        failure: { url: event.validatedURL, code: event.errorCode, description: event.errorDescription },
      };
    case 'did-stop-loading':
      if (event.crashed) return load.phase === 'gone' ? load : { phase: 'gone', navigation: load.navigation };
      if (event.onMountUrl || event.mainFrameLoading) return load;
      if (load.phase !== 'starting' && load.phase !== 'loading') return load;
      return { phase: 'ready', navigation: load.navigation };
    case 'render-process-gone':
      return load.phase === 'gone' ? load : { phase: 'gone', navigation: load.navigation };
    default: {
      const unreached: never = event;
      throw new Error(`unhandled frame load event ${(unreached as { kind: string }).kind}`);
    }
  }
}

export function frameHealthOf(load: FrameLoad): FrameHealth {
  switch (load.phase) {
    case 'starting':
    case 'loading':
      return 'loading';
    case 'ready':
      return 'live';
    case 'failed':
    case 'gone':
      return 'unreachable';
  }
}
