import { create } from 'zustand';
import { flushSync } from 'react-dom';
import { useCanvasStore } from '../store.js';
import { composable, recomposed } from '../compose.js';
import { studio } from '../../bridge.js';

export const useTabFrames = create<{ discarded: boolean; epoch: number }>(() => ({ discarded: false, epoch: 0 }));

type CapturePicture = (signal: AbortSignal) => Promise<(() => void) | void>;
const beforeDiscard = new Set<CapturePicture>();

export function beforeTabFramesDiscarded(capture: CapturePicture): () => void {
  beforeDiscard.add(capture);
  return () => { beforeDiscard.delete(capture); };
}

/** One discard or wake: a staged picture is applied only while its own run is the one still going (ONL-2987). */
type FramesRun = { phase: 'capturing' | 'applying' | 'settled' | 'cancelled'; controller: AbortController };

export function installTabFrames(): void {
  let latest: FramesRun | undefined;
  studio().onTabFrames(async ({ discarded, request }) => {
    if (latest !== undefined && latest.phase !== 'settled') {
      latest.phase = 'cancelled';
      latest.controller.abort();
    }
    const run: FramesRun = { phase: discarded ? 'capturing' : 'applying', controller: new AbortController() };
    latest = run;
    const pictures: (() => void)[] = [];
    const staged = async (): Promise<boolean> => {
      const { controller } = run;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...beforeDiscard].map(async capture => {
          const picture = await capture(controller.signal);
          if (!controller.signal.aborted && picture) pictures.push(picture);
        })),
        new Promise<void>(resolve => { timer = setTimeout(resolve, 1000); }),
      ]);
      clearTimeout(timer);
      controller.abort();
      return run.phase !== 'cancelled';
    };
    if (run.phase === 'capturing' && !await staged()) return;
    run.phase = 'applying';
    flushSync(() => {
      if (discarded) {
        for (const picture of pictures) picture();
        const state = useCanvasStore.getState();
        useCanvasStore.setState((current) => {
          const overlay = { ...current.overlay };
          for (const node of Object.values(current.doc?.nodes ?? {})) {
            const facts = overlay[node.id];
            if (node.kind === 'browser' && facts) overlay[node.id] = { ...facts, mountUrl: facts.currentUrl };
          }
          return recomposed(composable(current, { overlay }), current.nodes);
        });
        for (const node of Object.values(state.doc?.nodes ?? {})) {
          if (node.kind !== 'browser') continue;
          state.noteFrameLoad(node.id, { kind: 'release' });
        }
        useTabFrames.setState((previous) => ({ discarded, epoch: previous.epoch + 1 }));
      } else {
        useTabFrames.setState((previous) => ({ discarded, epoch: previous.epoch + (previous.discarded ? 1 : 0) }));
      }
    });
    run.phase = 'settled';
    studio().tabFramesApplied(request);
  });
}
