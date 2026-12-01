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

export function installTabFrames(): void {
  let current: { request: number; phase: 'capturing' | 'applying' | 'settled' | 'cancelled'; controller: AbortController } | undefined;
  studio().onTabFrames(async ({ discarded, request }) => {
    if (current) {
      current.phase = 'cancelled';
      current.controller.abort();
    }
    const run = { request, phase: discarded ? 'capturing' as const : 'applying' as const, controller: new AbortController() };
    current = run;
    const pictures: (() => void)[] = [];
    if (discarded) {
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
      if (current !== run) return;
    }
    current.phase = 'applying';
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
    current.phase = 'settled';
    studio().tabFramesApplied(request);
  });
}
