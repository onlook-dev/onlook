import type { IPC_SEND, IpcSendPayload } from '@studio/events';

export type InteractivePhase = IpcSendPayload<typeof IPC_SEND.uiInteractive>;

interface InteractiveNavigation {
  isSameDocument: boolean;
  isMainFrame: boolean;
}

export interface InteractiveSource {
  readonly mainFrame: object;
  on(event: 'did-start-navigation', listener: (navigation: InteractiveNavigation) => void): unknown;
  on(event: 'destroyed', listener: () => void): unknown;
  removeListener(event: 'did-start-navigation', listener: (navigation: InteractiveNavigation) => void): unknown;
  removeListener(event: 'destroyed', listener: () => void): unknown;
}

interface InteractiveSignals<Source extends InteractiveSource> {
  onInteractive: (listener: (source: Source, phase: InteractivePhase) => void) => () => void;
  onPresented: (listener: (source: Source) => void) => () => void;
}

interface InteractiveSourceOperation {
  owner: object;
  phase: InteractivePhase;
  removeListeners: () => void;
}

export function observeInteractiveSources<Source extends InteractiveSource>(
  signals: InteractiveSignals<Source>,
  listener: (source: Source, phase: InteractivePhase) => void,
): () => void {
  const observation: { phase: 'watching' | 'stopped' } = { phase: 'watching' };
  const sources = new Map<Source, InteractiveSourceOperation>();

  const removeInteractive = signals.onInteractive((source, phase) => {
    if (observation.phase !== 'watching') return;
    let operation = sources.get(source);
    if (operation === undefined) {
      const tracked: InteractiveSourceOperation = {
        owner: source.mainFrame,
        phase,
        removeListeners: () => {
          source.removeListener('did-start-navigation', onNavigation);
          source.removeListener('destroyed', onDestroyed);
        },
      };
      const isCurrent = (): boolean => observation.phase === 'watching' && sources.get(source) === tracked;
      const onNavigation = (navigation: InteractiveNavigation): void => {
        if (!isCurrent() || navigation.isSameDocument || !navigation.isMainFrame) return;
        tracked.owner = source.mainFrame;
        tracked.phase = 'loading';
        listener(source, 'loading');
      };
      const onDestroyed = (): void => {
        if (!isCurrent()) return;
        sources.delete(source);
        tracked.removeListeners();
      };
      sources.set(source, tracked);
      source.on('did-start-navigation', onNavigation);
      source.on('destroyed', onDestroyed);
      operation = tracked;
    }
    operation.owner = source.mainFrame;
    operation.phase = phase;
    listener(source, phase);
  });
  const removePresented = signals.onPresented((source) => {
    if (observation.phase !== 'watching') return;
    const operation = sources.get(source);
    if (operation?.phase === 'ready' && operation.owner === source.mainFrame) listener(source, 'ready');
  });

  return () => {
    if (observation.phase !== 'watching') return;
    observation.phase = 'stopped';
    removeInteractive();
    removePresented();
    for (const operation of sources.values()) operation.removeListeners();
    sources.clear();
  };
}
